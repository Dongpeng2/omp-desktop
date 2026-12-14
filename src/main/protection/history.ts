import { constants } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { DesktopError } from "../ipc"
import { validateName } from "./objects"
import { actor, assertScope, type Context, expected, type Manifest, readRef } from "./records"
import { loadCheckpoint, verifyIndex } from "./snapshot"
import {
  type FileRef,
  fileRef,
  type IndexRef,
  indexRef,
  type Tree,
  type VersionStep,
} from "./types"

export type History = {
  sourceId: string
  checkpointId: string
  runId: string
  undo: boolean
  excluded: Tree["excluded"]
  indexBefore: IndexRef
  indexAfter: IndexRef
  files: {
    relativePath: string
    parentIdentity: string
    before: FileRef
    after: FileRef
    steps: VersionStep[]
  }[]
}

const uuid = z.uuid().lowercase()

function check(valid: unknown): asserts valid {
  if (!valid) throw new DesktopError("conflict")
}

function records(ctx: Context, sourceId: string) {
  assertScope(ctx)
  const { db } = ctx
  const restore = db.prepare("SELECT * FROM restores WHERE id=?").get(sourceId)
  if (restore) {
    check(
      restore.state === "completed" &&
        !db
          .prepare(`SELECT 1 FROM checkpoints WHERE id=?
      UNION ALL SELECT 1 FROM mutations WHERE sourceId=? AND state!='cancelled'`)
          .get(sourceId, sourceId),
    )
  }
  const checkpointId = restore ? restore.checkpointId : sourceId
  check(typeof checkpointId === "string")
  const source = db
    .prepare(`SELECT c.*,r.state AS runState FROM checkpoints c
    JOIN runs r ON r.id=c.runId WHERE c.id=? AND r.sessionId=?
    AND c.state IN ('completed','interrupted')
    AND NOT EXISTS (SELECT 1 FROM checkpoints sibling WHERE sibling.runId=c.runId AND sibling.id!=c.id)`)
    .get(checkpointId, ctx.sessionId)
  if (!source || typeof source.runId !== "string") throw new DesktopError("stale")
  check(
    !db
      .prepare(`SELECT 1 FROM mutations WHERE (workspaceId=? OR rootIdentity=?)
    AND state NOT IN ('completed','cancelled')`)
      .get(ctx.workspaceId, ctx.root.identity),
  )
  const changes = restore
    ? db.prepare("SELECT * FROM restoreItems WHERE restoreId=? ORDER BY rowid").all(sourceId)
    : db.prepare("SELECT * FROM changes WHERE checkpointId=? ORDER BY rowid").all(sourceId)
  // 완료 시각이 아니라 같은 경로의 첫 쓰기부터 원장 순서로 타 세션의 재편집도 추적한다.
  const mutations = db
    .prepare(`WITH target AS (
    SELECT rowid AS seq,relativePath FROM mutations
    WHERE restoreId=? OR runId=? OR (checkpointId=? AND kind='ai-write')),
    first AS (SELECT relativePath,min(seq) AS start FROM target GROUP BY relativePath)
    SELECT m.*,t.seq FROM mutations m JOIN first f ON f.relativePath=m.relativePath AND m.rowid>=f.start
    LEFT JOIN target t ON t.seq=m.rowid
    WHERE t.seq IS NOT NULL OR (m.rootIdentity=? AND m.state='completed')
    ORDER BY m.rowid`)
    .all(
      restore ? sourceId : null,
      restore ? null : source.runId,
      restore ? null : checkpointId,
      ctx.root.identity,
    )
  return { source, checkpointId, undo: !!restore, changes, mutations }
}

function paths(point: Manifest) {
  const parents = new Map(point.tree.directories.map((d) => [d.relativePath, d.identity]))
  parents.set("", point.rootIdentity)
  const blocked = new Set(point.tree.excluded.map((e) => e.relativePath.toUpperCase()))
  for (const path of parents.keys()) blocked.add(path.toUpperCase())
  const originals = new Map(point.tree.files.map((f) => [f.relativePath.toUpperCase(), f]))
  const seen = new Set<string>()
  return (path: string) => {
    for (const name of path.split("/")) validateName(name)
    const key = path.toUpperCase()
    const parentIdentity = parents.get(path.substring(0, path.lastIndexOf("/")))
    const original = originals.get(key)
    check(
      parentIdentity &&
        !blocked.has(key) &&
        !seen.has(key) &&
        (!original || original.relativePath === path),
    )
    seen.add(key)
    return { parentIdentity, original: original?.file ?? { exists: false } }
  }
}

function proofs(ctx: Context, point: Manifest) {
  const indexes = new Map<string, IndexRef>()
  const contents = new Map<string, Buffer>()
  const volume = `${point.rootIdentity.split(":")[0]}:`
  async function index(ref: unknown) {
    check(typeof ref === "string")
    const known = indexes.get(ref)
    if (known) return known
    const next = await readRef(ctx, ref, indexRef)
    check(
      point.index.git
        ? next.git &&
            next.commonIdentity === point.index.commonIdentity &&
            next.adminIdentity === point.index.adminIdentity
        : !next.git,
    )
    if (!isDeepStrictEqual(next, point.index)) await verifyIndex(ctx, next)
    ctx.assertAccess()
    indexes.set(ref, next)
    return next
  }
  async function bytes(file: FileRef) {
    if (!file.exists) return null
    check(
      (file.mode & constants.S_IFMT) === constants.S_IFREG &&
        file.identity.startsWith(volume) &&
        !file.identity.endsWith(":0") &&
        file.identity !== point.rootIdentity,
    )
    const data = contents.get(file.sha256) ?? (await ctx.objects.get(file.sha256))
    check(data.length === file.size)
    contents.set(file.sha256, data)
    ctx.assertAccess()
    return data
  }
  async function receipt(row: Record<string, unknown>) {
    const { id, relativePath, preRef, expectedRef, observedRef } = row
    check(
      typeof id === "string" &&
        uuid.safeParse(id).success &&
        typeof relativePath === "string" &&
        typeof row.intent === "string" &&
        typeof preRef === "string" &&
        typeof expectedRef === "string" &&
        typeof observedRef === "string",
    )
    for (const name of relativePath.split("/")) validateName(name)
    const intent = actor.parse(JSON.parse(row.intent))
    const cancelled = row.state === "cancelled"
    check(
      (row.state === "completed" || cancelled) &&
        row.rootIdentity === point.rootIdentity &&
        row.workspaceId === point.workspaceId &&
        row.generation &&
        row.stagedName === `.omp-desktop-${id}.stage` &&
        row.detachedName === `.omp-desktop-${id}.held`,
    )
    check(
      intent.kind === row.kind &&
        JSON.stringify(intent) === row.intent &&
        row.checkpointId === ("checkpointId" in intent ? intent.checkpointId : null) &&
        row.runId === ("runId" in intent ? intent.runId : null) &&
        row.toolCallId === ("toolCallId" in intent ? intent.toolCallId : null) &&
        row.sourceId === ("sourceId" in intent ? intent.sourceId : null) &&
        row.restoreId === ("restoreId" in intent ? intent.restoreId : null) &&
        ("restoreId" in intent || row.ordinal === 0),
    )
    const atWrite = await index(row.indexRef)
    if (atWrite.git) {
      const path = relativePath.toUpperCase()
      for (const entry of atWrite.entries) {
        if (entry.mode !== "160000" && entry.mode !== "120000") continue
        const excluded = entry.relativePath.toUpperCase()
        check(path !== excluded && !path.startsWith(`${excluded}/`))
      }
    }
    const pre = await readRef(ctx, preRef, fileRef)
    const desired = await readRef(ctx, expectedRef, expected)
    const observed = await readRef(ctx, observedRef, fileRef)
    const preHash = pre.exists ? pre.sha256 : "absent"
    const expectedHash = desired.exists ? desired.sha256 : "absent"
    check(
      preHash !== expectedHash &&
        (!pre.exists ||
          (pre.identity !== row.stagedIdentity && pre.identity !== row.parentIdentity)) &&
        row.stagedIdentity !== row.parentIdentity,
    )
    if (cancelled) {
      check(preRef === observedRef)
      await bytes(pre)
      if (desired.exists) check((await ctx.objects.get(desired.sha256)).length === desired.size)
    } else
      check(
        desired.exists
          ? observed.exists &&
              observed.identity === row.stagedIdentity &&
              observed.sha256 === desired.sha256 &&
              observed.size === desired.size
          : !observed.exists && row.stagedIdentity === null,
      )
    return { id, relativePath, preRef, intent, pre, observed, preHash, expectedHash, cancelled }
  }
  return { index, bytes, receipt }
}

export async function history(ctx: Context, sourceId: string): Promise<History> {
  try {
    if (!uuid.safeParse(sourceId).success) throw new DesktopError("invalid")
    const generation = ctx.generation
    const journal = records(ctx, sourceId)
    const { undo, checkpointId, changes, mutations } = journal
    const point = await loadCheckpoint(ctx, checkpointId)
    const { bytes, index, receipt } = proofs(ctx, point)
    const files = new Map<string, History["files"][number]>()
    const locate = paths(point)
    const first = changes[0]
    const batch = mutations[0]
    const indexBefore = undo
      ? await index(batch?.indexRef)
      : first
        ? await index(first.indexBefore)
        : point.index
    const indexAfter = first && !undo ? await index(first.indexAfter) : indexBefore
    if (!undo) check(isDeepStrictEqual(point.index, indexBefore))
    if (!undo)
      for (const row of changes) {
        const { relativePath, beforeRef, afterRef } = row
        check(
          first &&
            typeof relativePath === "string" &&
            typeof beforeRef === "string" &&
            typeof afterRef === "string" &&
            row.indexBefore === first.indexBefore &&
            row.indexAfter === first.indexAfter,
        )
        const { parentIdentity, original } = locate(relativePath)
        const before = await readRef(ctx, beforeRef, fileRef)
        const after = await readRef(ctx, afterRef, fileRef)
        check(
          isDeepStrictEqual(before, original) &&
            (!after.exists || after.identity !== parentIdentity),
        )
        await bytes(before)
        await bytes(after)
        files.set(relativePath, { relativePath, parentIdentity, before, after, steps: [] })
      }
    const last = new Map<string, FileRef>()
    const reachedEnd = new Set<string>()
    async function gap(file: History["files"][number], next: FileRef) {
      const previous = last.get(file.relativePath) ?? file.before
      if (isDeepStrictEqual(previous, next)) return
      const before = await bytes(previous)
      const after = await bytes(next)
      // 바이트가 같은데 게시 정체만 다른 경우에는 연속성을 증명할 수 없다.
      check(before !== after || (!file.steps.length && next === file.after))
      file.steps.push({ id: `gap:${file.steps.length}`, before, after, owned: false })
    }
    const calls = new Set<string>()
    const created = new Map<string, string>()
    let ordinal = 0
    for (const row of mutations) {
      const { id, relativePath, preRef, intent, pre, observed, preHash, expectedHash, cancelled } =
        await receipt(row)
      const owned = row.seq !== null
      if (owned) check(row.sessionId === point.sessionId && row.checkpointId === checkpointId)
      if (owned && !undo) {
        check(
          intent.kind === "ai-write" &&
            intent.runId === point.runId &&
            row.generation === point.generation &&
            !calls.has(intent.toolCallId),
        )
        calls.add(intent.toolCallId)
      }
      if (owned && undo) {
        const item = changes[ordinal]
        check(
          item &&
            item.relativePath === relativePath &&
            item.preRef === preRef &&
            item.preHash === preHash &&
            item.expectedHash === expectedHash &&
            item.state === (cancelled ? "cancelled" : "applied"),
        )
        check(
          row.generation === batch?.generation &&
            row.indexRef === batch?.indexRef &&
            row.ordinal === ordinal,
        )
        check(
          intent.kind === "restore" &&
            intent.sourceId === checkpointId &&
            intent.restoreId === sourceId,
        )
        for (const change of intent.changeIds) {
          check(!calls.has(change))
          calls.add(change)
        }
        ordinal++
        if (cancelled) continue
        files.set(relativePath, {
          relativePath,
          parentIdentity: locate(relativePath).parentIdentity,
          before: pre,
          after: observed,
          steps: [],
        })
      }
      if (cancelled) continue
      const file = files.get(relativePath)
      check(file && file.parentIdentity === row.parentIdentity)
      if (owned && !undo && !file.before.exists) {
        if (pre.exists) check(created.get(relativePath) === pre.identity)
        if (observed.exists) created.set(relativePath, observed.identity)
        else created.delete(relativePath)
      }
      await gap(file, pre)
      file.steps.push({ id, before: await bytes(pre), after: await bytes(observed), owned })
      last.set(relativePath, observed)
      if (owned) reachedEnd.delete(relativePath)
      if (isDeepStrictEqual(observed, file.after) || (!owned && isDeepStrictEqual(pre, file.after)))
        reachedEnd.add(relativePath)
    }
    if (undo) check(files.size && ordinal === changes.length)
    for (const file of files.values()) {
      if (!reachedEnd.has(file.relativePath)) await gap(file, file.after)
      if ((await bytes(file.before)) === (await bytes(file.after)))
        for (const step of file.steps) step.owned = false
    }
    if (!isDeepStrictEqual(journal, records(ctx, sourceId)) || ctx.generation !== generation)
      throw new DesktopError("stale")
    return {
      sourceId,
      checkpointId,
      runId: point.runId,
      undo,
      excluded: point.tree.excluded,
      indexBefore,
      indexAfter,
      files: [...files.values()],
    }
  } catch (error) {
    if (error instanceof DesktopError) throw error
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      throw new DesktopError("invalid")
    throw new DesktopError("io")
  }
}
