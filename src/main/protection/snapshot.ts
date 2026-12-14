import { createHash, randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { transaction } from "../database"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { captureIndex } from "./git-index"
import { scan, separate, validateName } from "./objects"
import {
  actor,
  assertScope,
  type Context,
  expected,
  type Manifest,
  manifest,
  readRef,
  saveRef,
} from "./records"
import { type FileRef, fileRef, type IndexRef, indexRef } from "./types"

function check(valid: unknown): asserts valid {
  if (!valid) throw new DesktopError("conflict")
}

function running(ctx: Context, runId: string) {
  assertScope(ctx)
  separate(ctx.root, ctx.objects.directory)
  if (ctx.repository) separate(ctx.repository, ctx.objects.directory)
  if (
    !ctx.db
      .prepare(
        `SELECT 1 FROM runs WHERE id=? AND sessionId=? AND state='running' AND endedAt IS NULL`,
      )
      .get(runId, ctx.sessionId)
  )
    throw new DesktopError("denied")
  check(
    !ctx.db
      .prepare(`SELECT 1 FROM mutations WHERE (workspaceId=? OR rootIdentity=?)
    AND state NOT IN ('completed','cancelled')`)
      .get(ctx.workspaceId, ctx.root.identity),
  )
}

function sourceRow(ctx: Context, id: string) {
  assertScope(ctx)
  const row = ctx.db
    .prepare(`SELECT c.runId,c.sourceRef,c.state,r.state AS runState
    FROM checkpoints c JOIN runs r ON r.id=c.runId WHERE c.id=? AND r.sessionId=?
    AND c.state IN ('ready','completed','interrupted')`)
    .get(id, ctx.sessionId)
  if (!row || typeof row.sourceRef !== "string") throw new DesktopError("denied")
  return { runId: row.runId, sourceRef: row.sourceRef, state: row.state, runState: row.runState }
}

function gitlinks(index: IndexRef) {
  return index.git
    ? index.entries.filter((entry) => entry.mode === "160000").map((entry) => entry.relativePath)
    : []
}

async function capture(ctx: Context, original?: IndexRef) {
  const index = await captureIndex(ctx.root, ctx.repository, ctx.objects)
  ctx.assertAccess()
  const links = gitlinks(index)
  // 실행 중 gitlink가 제거돼도 최초 제외 범위까지 보호 대상을 넓히지 않는다.
  if (original) for (const path of gitlinks(original)) links.push(path)
  const tree = await scan(ctx.root, ctx.objects, links)
  ctx.assertAccess()
  check(!tree.excluded.some((item) => item.reason === "reserved"))
  return { index, tree, links }
}

async function stable(ctx: Context, snapshot: Manifest, sourceRef: string, links: string[]) {
  const tree = await scan(ctx.root, ctx.objects, links)
  ctx.assertAccess()
  check(isDeepStrictEqual(tree, snapshot.tree))
  const index = await captureIndex(ctx.root, ctx.repository, ctx.objects)
  ctx.assertAccess()
  check(isDeepStrictEqual(index, snapshot.index))
  await ctx.objects.get(sourceRef)
  ctx.assertAccess()
}

function metadata(ctx: Context, relativePath: string) {
  try {
    return lstatSync(join(ctx.root.displayPath, relativePath), {
      bigint: true,
      throwIfNoEntry: false,
    })
  } catch {
    throw new DesktopError("io")
  }
}

function repositoryBoundary(ctx: Context, { index, tree }: Manifest) {
  const dot = metadata(ctx, ".git")
  if (!index.git) {
    check(!dot)
    return
  }
  check(
    dot &&
      tree.excluded.find((item) => item.reason === "git")?.identity === `${dot.dev}:${dot.ino}`,
  )
  check(
    index.adminIdentity === index.commonIdentity
      ? dot.isDirectory()
      : dot.isFile() && dot.nlink === 1n,
  )
}

// 마지막 비동기 인덱스·객체 확인 중 바뀐 부모나 링크를 커밋하지 않는다.
function unchanged(ctx: Context, snapshot: Manifest) {
  repositoryBoundary(ctx, snapshot)
  const { tree } = snapshot
  for (const { relativePath, identity } of tree.directories) {
    const stat = metadata(ctx, relativePath)
    check(stat?.isDirectory() && `${stat.dev}:${stat.ino}` === identity)
  }
  for (const { relativePath, file } of tree.files) {
    const stat = metadata(ctx, relativePath)
    check(
      file.exists &&
        stat?.isFile() &&
        stat.nlink === 1n &&
        `${stat.dev}:${stat.ino}` === file.identity &&
        Number(stat.mode) === file.mode &&
        Number(stat.size) === file.size,
    )
  }
}

export async function verifyIndex(ctx: Context, index: IndexRef) {
  if (!index.git) return
  const repository = ctx.repository
  check(repository)
  separate(repository, ctx.objects.directory)
  const common = inspectRoot(join(repository.displayPath, ".git"))
  check(common.identity === index.commonIdentity)
  if (repository.identity === ctx.root.identity) check(index.adminIdentity === common.identity)
  else {
    const row = ctx.db
      .prepare("SELECT repoKey FROM workspaces WHERE id=? AND kind='worktree'")
      .get(ctx.workspaceId)
    check(row?.repoKey === JSON.stringify([common.rootKey, common.identity]))
  }
  if (!index.index.exists) {
    check(!index.entries.length)
    return
  }
  const raw = await ctx.objects.get(index.index.sha256)
  ctx.assertAccess()
  check(
    raw.length === index.index.size &&
      raw.length >= 32 &&
      raw.toString("latin1", 0, 4) === "DIRC" &&
      raw.readUInt32BE(8) === index.entries.length,
  )
  const stages = new Set<string>()
  for (const { relativePath, oid, stage, mode, blob } of index.entries) {
    for (const name of relativePath.split("/")) validateName(name)
    const key = `${stage}:${relativePath.toUpperCase()}`
    check(!stages.has(key) && !/^0+$/.test(oid))
    stages.add(key)
    if (mode === "160000") {
      check(!blob)
      continue
    }
    check(blob && ["100644", "100755", "120000"].includes(mode))
    const bytes = await ctx.objects.get(blob)
    ctx.assertAccess()
    const hash = createHash(oid.length === 40 ? "sha1" : "sha256")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex")
    check(hash === oid)
  }
}

function boundaries({ rootIdentity, tree, index }: Manifest, links: Set<string>) {
  const parents = new Map([["", rootIdentity]])
  const paths = new Set<string>()
  const ids = new Set([rootIdentity])
  const excluded = new Set<string>()
  function register(path: string, identity: string | null, git = false) {
    const key = path.toUpperCase()
    check(!paths.has(key))
    paths.add(key)
    const slash = path.lastIndexOf("/")
    check(slash !== 0)
    const name = path.slice(slash + 1)
    if (git) check(slash === -1 && name.toLowerCase() === ".git")
    else validateName(name)
    if (identity !== null) {
      check(!ids.has(identity) && identity.split(":")[0] === rootIdentity.split(":")[0])
      ids.add(identity)
    }
    return parents.get(path.substring(0, slash))
  }
  for (const { relativePath, identity } of tree.directories) {
    check(register(relativePath, identity))
    parents.set(relativePath, identity)
  }
  for (const { relativePath, file, parentIdentity } of tree.files) {
    check(file.exists && register(relativePath, file.identity) === parentIdentity)
  }
  let dotGit = false
  for (const { relativePath, identity, parentIdentity, reason } of tree.excluded) {
    check(reason !== "reserved")
    const parent = register(relativePath, null, reason === "git")
    if (identity === null) check(links.has(relativePath) && reason === "repository")
    check((parent ?? null) === parentIdentity && (parent || identity === null))
    if (reason === "git") {
      check(
        index.git &&
          (index.commonIdentity !== index.adminIdentity || identity === index.commonIdentity),
      )
      dotGit = true
    }
    if (links.has(relativePath)) check(reason === "repository")
    excluded.add(relativePath)
  }
  check(dotGit === index.git)
  for (const link of links) {
    let path = link
    while (!excluded.has(path)) {
      const slash = path.lastIndexOf("/")
      check(slash > 0)
      path = path.slice(0, slash)
    }
  }
}

async function verify(ctx: Context, snapshot: Manifest, links = gitlinks(snapshot.index)) {
  separate(ctx.root, ctx.objects.directory)
  boundaries(snapshot, new Set(links))
  await verifyIndex(ctx, snapshot.index)
  ctx.assertAccess()
  for (const { file } of snapshot.tree.files) {
    check(file.exists && (await ctx.objects.get(file.sha256)).length === file.size)
    ctx.assertAccess()
  }
}

export async function checkpoint(
  ctx: Context,
  runId: string,
): Promise<{ id: string; manifest: Manifest }> {
  const { db, root, projectId, workspaceId, sessionId, generation } = ctx
  const id = randomUUID()
  transaction(db, () => {
    running(ctx, runId)
    check(!db.prepare("SELECT 1 FROM checkpoints WHERE runId=?").get(runId))
    db.prepare("INSERT INTO checkpoints(id,runId,state,createdAt) VALUES(?,?,'preparing',?)").run(
      id,
      runId,
      Date.now(),
    )
  })
  try {
    const { index, tree, links } = await capture(ctx)
    ctx.assertAccess()
    const snapshot = manifest.parse({
      version: 1,
      id,
      projectId,
      workspaceId,
      sessionId,
      generation,
      rootIdentity: root.identity,
      runId,
      index,
      tree,
    })
    const sourceRef = await saveRef(ctx, snapshot)
    ctx.assertAccess()
    await verify(ctx, snapshot, links)
    ctx.assertAccess()
    await stable(ctx, snapshot, sourceRef, links)
    transaction(db, () => {
      running(ctx, runId)
      unchanged(ctx, snapshot)
      check(
        ctx.generation === generation &&
          db
            .prepare(`UPDATE checkpoints SET state='ready',sourceRef=?
        WHERE id=? AND runId=? AND state='preparing' AND sourceRef IS NULL`)
            .run(sourceRef, id, runId).changes === 1,
      )
    })
    return { id, manifest: snapshot }
  } catch (error) {
    assertScope(ctx)
    if (ctx.generation !== generation || (error instanceof DesktopError && error.code === "stale"))
      throw new DesktopError("stale")
    db.prepare(
      "UPDATE checkpoints SET state='failed' WHERE id=? AND runId=? AND state='preparing'",
    ).run(id, runId)
    throw error instanceof DesktopError ? error : new DesktopError("io")
  }
}

export async function loadCheckpoint(ctx: Context, id: string): Promise<Manifest> {
  const row = sourceRow(ctx, id)
  const snapshot = await verifyCheckpointSource(ctx, id, row)
  check(isDeepStrictEqual(sourceRow(ctx, id), row))
  return snapshot
}

// Verify stored bytes and lineage, not access: callers pin the source row before and after this read.
export async function verifyCheckpointSource(
  ctx: Context,
  id: string,
  row: { runId: unknown; sourceRef: string },
): Promise<Manifest> {
  separate(ctx.root, ctx.objects.directory)
  const snapshot = await readRef(ctx, row.sourceRef, manifest)
  ctx.assertAccess()
  check(
    snapshot.id === id &&
      snapshot.runId === row.runId &&
      snapshot.sessionId === ctx.sessionId &&
      snapshot.workspaceId === ctx.workspaceId &&
      snapshot.projectId === ctx.projectId &&
      snapshot.rootIdentity === ctx.root.identity &&
      snapshot.index.git === !!ctx.repository,
  )
  await verify(ctx, snapshot)
  ctx.assertAccess()
  if (snapshot.index.git && ctx.repository?.identity !== ctx.root.identity) {
    const current = await captureIndex(ctx.root, ctx.repository, ctx.objects)
    ctx.assertAccess()
    check(
      current.git &&
        current.commonIdentity === snapshot.index.commonIdentity &&
        current.adminIdentity === snapshot.index.adminIdentity,
    )
  }
  repositoryBoundary(ctx, snapshot)
  check(
    !ctx.db
      .prepare(`SELECT 1 FROM mutations WHERE kind='ai-write' AND (runId=? OR checkpointId=?)
    AND (sessionId!=? OR workspaceId!=? OR rootIdentity!=? OR generation!=? OR runId!=? OR checkpointId!=?)`)
      .get(
        snapshot.runId,
        id,
        ctx.sessionId,
        ctx.workspaceId,
        ctx.root.identity,
        snapshot.generation,
        snapshot.runId,
        id,
      ),
  )
  return snapshot
}

const absent: FileRef = { exists: false }

function receipts(ctx: Context, source: Manifest) {
  return ctx.db
    .prepare(`SELECT * FROM mutations WHERE (kind='ai-write' AND checkpointId=?)
    OR (rootIdentity=? AND state!='cancelled' AND createdAt >= (SELECT createdAt FROM checkpoints WHERE id=?))
    ORDER BY rowid`)
    .all(source.id, source.rootIdentity, source.id)
}

async function provenance(
  ctx: Context,
  source: Manifest,
  rows: Record<string, unknown>[],
  first: Map<string, FileRef>,
  last: Map<string, FileRef>,
) {
  const parents = new Map(source.tree.directories.map((item) => [item.relativePath, item.identity]))
  parents.set("", source.rootIdentity)
  const previous = new Map<string, FileRef>()
  const mixed = new Set<string>()
  const calls = new Set<string>()
  const indexes = new Set<string>()
  for (const row of rows) {
    const path = row.relativePath
    check(typeof path === "string")
    if (row.state === "cancelled") continue
    if (row.kind !== "ai-write" || row.checkpointId !== source.id || row.state !== "completed") {
      mixed.add(path.toUpperCase())
      continue
    }
    for (const name of path.split("/")) validateName(name)
    check(
      typeof row.intent === "string" &&
        typeof row.preRef === "string" &&
        typeof row.observedRef === "string" &&
        typeof row.expectedRef === "string" &&
        typeof row.indexRef === "string" &&
        row.sourceId === null &&
        row.restoreId === null &&
        row.ordinal === 0 &&
        row.stagedName === `.omp-desktop-${row.id}.stage` &&
        row.detachedName === `.omp-desktop-${row.id}.held` &&
        row.parentIdentity === parents.get(path.substring(0, path.lastIndexOf("/"))),
    )
    const parsed = actor.safeParse(JSON.parse(row.intent))
    check(
      parsed.success &&
        parsed.data.kind === "ai-write" &&
        parsed.data.runId === source.runId &&
        parsed.data.checkpointId === source.id &&
        parsed.data.toolCallId === row.toolCallId &&
        !calls.has(parsed.data.toolCallId),
    )
    calls.add(parsed.data.toolCallId)
    const pre = await readRef(ctx, row.preRef, fileRef)
    ctx.assertAccess()
    const intended = await readRef(ctx, row.expectedRef, expected)
    ctx.assertAccess()
    const observed = await readRef(ctx, row.observedRef, fileRef)
    ctx.assertAccess()
    check(
      intended.exists
        ? observed.exists &&
            observed.identity === row.stagedIdentity &&
            observed.sha256 === intended.sha256 &&
            observed.size === intended.size
        : !observed.exists && row.stagedIdentity === null,
    )
    check((pre.exists ? pre.sha256 : null) !== (observed.exists ? observed.sha256 : null))
    for (const file of [pre, observed]) {
      if (!file.exists) continue
      check((await ctx.objects.get(file.sha256)).length === file.size)
      ctx.assertAccess()
    }
    if (!indexes.has(row.indexRef)) {
      const index = await readRef(ctx, row.indexRef, indexRef)
      ctx.assertAccess()
      check(index.git === source.index.git)
      await verifyIndex(ctx, index)
      ctx.assertAccess()
      indexes.add(row.indexRef)
    }
    if (!isDeepStrictEqual(pre, previous.get(path) ?? first.get(path) ?? absent))
      mixed.add(path.toUpperCase())
    previous.set(path, observed)
  }
  const result = new Map<string, string>()
  for (const [path, file] of previous) {
    result.set(
      path,
      !mixed.has(path.toUpperCase()) && isDeepStrictEqual(file, last.get(path) ?? absent)
        ? "ai"
        : "mixed",
    )
  }
  return result
}

export async function finishCheckpoint(
  ctx: Context,
  id: string,
  interrupted: boolean,
): Promise<void> {
  const { db, generation } = ctx
  const row = sourceRow(ctx, id)
  const before = await loadCheckpoint(ctx, id)
  ctx.assertAccess()
  if (row.state !== "ready") return
  if (before.generation !== generation && !(interrupted && row.runState === "interrupted"))
    throw new DesktopError("stale")
  check(row.runState === "running" || row.runState === (interrupted ? "interrupted" : "completed"))
  const { index, tree, links } = await capture(ctx, before.index)
  ctx.assertAccess()
  const after = manifest.parse({ ...before, index, tree })
  await verify(ctx, after, links)
  ctx.assertAccess()
  const indexBefore = await saveRef(ctx, before.index)
  ctx.assertAccess()
  const indexAfter = isDeepStrictEqual(before.index, after.index)
    ? indexBefore
    : await saveRef(ctx, after.index)
  ctx.assertAccess()
  const first = new Map(before.tree.files.map((item) => [item.relativePath, item.file]))
  const last = new Map(after.tree.files.map((item) => [item.relativePath, item.file]))
  const history = receipts(ctx, before)
  const ownership = await provenance(ctx, before, history, first, last)
  ctx.assertAccess()
  const paths = new Set(ownership.keys())
  for (const [path, file] of first) if (!isDeepStrictEqual(file, last.get(path))) paths.add(path)
  for (const path of last.keys()) if (!first.has(path)) paths.add(path)
  // 제외한 파일이나 하위 트리는 부재의 증거가 아니다.
  const blocked = new Set<string>()
  for (const snapshot of [before, after]) {
    for (const item of snapshot.tree.excluded) blocked.add(item.relativePath.toUpperCase())
  }
  for (const path of paths) {
    let prefix = path.toUpperCase()
    for (;;) {
      check(!blocked.has(prefix))
      const slash = prefix.lastIndexOf("/")
      if (slash < 0) break
      prefix = prefix.slice(0, slash)
    }
  }
  if (indexAfter !== indexBefore) {
    check(
      before.index.git &&
        after.index.git &&
        before.index.adminIdentity === after.index.adminIdentity &&
        before.index.commonIdentity === after.index.commonIdentity,
    )
    const initial = Map.groupBy(before.index.entries, (entry) => entry.relativePath)
    const final = Map.groupBy(after.index.entries, (entry) => entry.relativePath)
    for (const [path, entries] of initial)
      if (!isDeepStrictEqual(entries, final.get(path))) paths.add(path)
    for (const path of final.keys()) if (!initial.has(path)) paths.add(path)
  }
  const changes: { path: string; beforeRef: string; afterRef: string }[] = []
  for (const path of paths) {
    const initial = first.get(path) ?? absent
    const final = last.get(path) ?? absent
    const beforeRef = await saveRef(ctx, initial)
    ctx.assertAccess()
    const afterRef = await saveRef(ctx, final)
    ctx.assertAccess()
    changes.push({ path, beforeRef, afterRef })
  }
  await stable(ctx, after, row.sourceRef, links)
  transaction(db, () => {
    check(isDeepStrictEqual(row, sourceRow(ctx, id)) && ctx.generation === generation)
    check(isDeepStrictEqual(history, receipts(ctx, before)))
    check(!db.prepare("SELECT 1 FROM changes WHERE checkpointId=?").get(id))
    unchanged(ctx, after)
    const insert =
      db.prepare(`INSERT INTO changes(checkpointId,relativePath,beforeRef,afterRef,indexBefore,indexAfter,attribution)
      VALUES(?,?,?,?,?,?,?)`)
    for (const change of changes) {
      insert.run(
        id,
        change.path,
        change.beforeRef,
        change.afterRef,
        indexBefore,
        indexAfter,
        ownership.get(change.path) ?? "unknown",
      )
    }
    check(
      db
        .prepare("UPDATE checkpoints SET state=? WHERE id=? AND state='ready'")
        .run(interrupted ? "interrupted" : "completed", id).changes === 1,
    )
  })
}
