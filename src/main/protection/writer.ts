import { hash, randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { transaction } from "../database"
import { DesktopError } from "../ipc"
import { captureIndex } from "./git-index"
import { mutate, type Phase } from "./mutation"
import { safeFile } from "./objects"
import {
  actor,
  assertOwner,
  type Context,
  type Expected,
  expected as expectedSchema,
  manifest,
  type OwnerContext,
  readRef,
  saveRef,
  storedKind,
  type Write,
} from "./records"
import { fileRef, type IndexRef, indexRef } from "./types"

function check(ok: boolean) {
  if (!ok) throw new DesktopError("conflict")
}

type Target = Omit<Write, "index"> & { expected: Expected }

function authorize(write: Write): Target {
  const parsed = actor.safeParse(write.actor)
  if (
    !parsed.success ||
    typeof write.relativePath !== "string" ||
    (write.after !== null && !Buffer.isBuffer(write.after)) ||
    !fileRef.safeParse(write.before).success
  )
    throw new DesktopError("invalid")
  const { after, relativePath, parentIdentity } = write
  const expected: Expected =
    after === null
      ? { exists: false }
      : { exists: true, sha256: hash("sha256", after), size: after.length }
  return {
    actor: parsed.data,
    relativePath,
    parentIdentity,
    before: { ...write.before },
    expected,
    after,
  }
}

async function undoSource(
  ctx: Context,
  owner: Extract<Write["actor"], { kind: "restore-undo" }>,
  targets: Target[],
) {
  const { sourceId, checkpointId } = owner
  const applied = ctx.db.prepare(`SELECT m.*,i.preHash,i.expectedHash FROM restores r
    JOIN restoreItems i ON i.restoreId=r.id JOIN mutations m ON m.restoreId=i.restoreId AND m.relativePath=i.relativePath
    WHERE r.id=? AND r.checkpointId=? AND r.state IN ('completed','pending')
      AND i.relativePath=? AND i.state='applied' AND i.preRef=m.preRef
      AND m.kind='restore' AND m.checkpointId=r.checkpointId AND m.sourceId=r.checkpointId
      AND m.sessionId=? AND m.workspaceId=? AND m.rootIdentity=? AND m.parentIdentity=?
      AND m.state='completed' AND m.runId IS NULL AND m.toolCallId IS NULL`)
  const receipts = () =>
    targets.map((target) => {
      const rows = applied.all(
        sourceId,
        checkpointId,
        target.relativePath,
        ctx.sessionId,
        ctx.workspaceId,
        ctx.root.identity,
        target.parentIdentity,
      )
      if (rows.length !== 1 || !rows[0]) throw new DesktopError("conflict")
      return rows[0]
    })
  const snapshot = receipts()
  for (const row of snapshot) {
    const intent = actor.parse(JSON.parse(String(row.intent)))
    check(
      intent.kind === "restore" &&
        intent.restoreId === sourceId &&
        intent.sourceId === checkpointId &&
        intent.checkpointId === checkpointId &&
        JSON.stringify(intent) === row.intent,
    )
    const before = await readRef(ctx, String(row.preRef), fileRef)
    const expected = await readRef(ctx, String(row.expectedRef), expectedSchema)
    const observed = await readRef(ctx, String(row.observedRef), fileRef)
    await readRef(ctx, String(row.indexRef), indexRef)
    check(
      row.preHash === (before.exists ? before.sha256 : "absent") &&
        row.expectedHash === (expected.exists ? expected.sha256 : "absent") &&
        row.preHash !== row.expectedHash,
    )
    if (before.exists) check((await ctx.objects.get(before.sha256)).length === before.size)
    if (expected.exists) {
      check(
        observed.exists &&
          observed.identity === row.stagedIdentity &&
          observed.sha256 === expected.sha256 &&
          observed.size === expected.size &&
          (await ctx.objects.get(expected.sha256)).length === expected.size,
      )
    } else check(!observed.exists && row.stagedIdentity === null)
  }
  return () => check(isDeepStrictEqual(receipts(), snapshot))
}

async function source(
  ctx: OwnerContext,
  owner: Write["actor"],
  targets: Target[],
  index: IndexRef,
) {
  if (owner.kind === "editor-save" || owner.kind === "rule-create") return
  if (ctx.sessionId === null) throw new DesktopError("denied")
  const { checkpointId } = owner
  const lookup = ctx.db.prepare(`SELECT c.sourceRef,c.state,c.runId,r.state AS runState,r.endedAt
    FROM checkpoints c JOIN runs r ON c.runId=r.id WHERE c.id=? AND r.sessionId=?`)
  const binding = lookup.get(checkpointId, ctx.sessionId)
  if (typeof binding?.sourceRef !== "string") throw new DesktopError("stale")
  const point = await readRef(ctx, binding.sourceRef, manifest)
  check(
    point.id === checkpointId &&
      point.sessionId === ctx.sessionId &&
      point.projectId === ctx.projectId &&
      point.workspaceId === ctx.workspaceId &&
      point.rootIdentity === ctx.root.identity &&
      point.runId === binding.runId,
  )
  check(
    point.index.git
      ? index.git &&
          point.index.commonIdentity === index.commonIdentity &&
          point.index.adminIdentity === index.adminIdentity
      : !index.git,
  )
  if (owner.kind === "ai-write") {
    check(
      binding.state === "ready" &&
        binding.runState === "running" &&
        binding.endedAt === null &&
        point.runId === owner.runId &&
        point.generation === ctx.generation,
    )
  } else {
    check(binding.state === "completed" || binding.state === "interrupted")
    if (owner.kind === "restore") check(owner.sourceId === checkpointId)
  }
  let verifyPredecessor: (() => void) | undefined
  for (const { relativePath, parentIdentity, before } of targets) {
    const parent = relativePath.slice(0, relativePath.lastIndexOf("/") + 1)
    check(
      parent
        ? point.tree.directories.some(
            (d) => `${d.relativePath}/` === parent && d.identity === parentIdentity,
          )
        : ctx.root.identity === parentIdentity,
    )
    const path = relativePath.toUpperCase()
    check(
      !point.tree.excluded.some((e) => {
        const excluded = e.relativePath.toUpperCase()
        return e.reason === "reserved" || path === excluded || path.startsWith(`${excluded}/`)
      }),
    )
    check(!point.tree.directories.some((d) => d.relativePath.toUpperCase() === path))
    const original = point.tree.files.find((f) => f.relativePath.toUpperCase() === path)
    if (original) {
      check(
        original.relativePath === relativePath &&
          original.parentIdentity === parentIdentity &&
          original.file.exists,
      )
      if (original.file.exists)
        check((await ctx.objects.get(original.file.sha256)).length === original.file.size)
    }
    if (owner.kind === "ai-write") {
      // 새 해시를 알아도 다른 작업이 쓴 파일의 소유권까지 얻는 것은 아니다.
      const previous =
        ctx.db.prepare(`SELECT id,sessionId,workspaceId,runId,generation,checkpointId,kind,parentIdentity,relativePath,observedRef
        FROM mutations WHERE rootIdentity=? AND relativePath=? COLLATE NOCASE AND state='completed'
        AND (runId=? OR createdAt >= (SELECT createdAt FROM checkpoints WHERE id=?))
        ORDER BY rowid DESC LIMIT 1`)
      const receipt = () => previous.get(ctx.root.identity, relativePath, owner.runId, checkpointId)
      const row = receipt()
      let baseline = original?.file ?? { exists: false }
      if (row) {
        check(
          row.sessionId === ctx.sessionId &&
            row.workspaceId === ctx.workspaceId &&
            row.runId === owner.runId &&
            row.generation === ctx.generation &&
            row.checkpointId === checkpointId &&
            row.kind === "ai-write" &&
            row.parentIdentity === parentIdentity &&
            row.relativePath === relativePath &&
            typeof row.observedRef === "string",
        )
        baseline = await readRef(ctx, String(row.observedRef), fileRef)
      }
      check(isDeepStrictEqual(before, baseline))
      verifyPredecessor = () => check(isDeepStrictEqual(receipt(), row))
    }
  }
  const verifyUndo =
    owner.kind === "restore-undo" ? await undoSource(ctx, owner, targets) : undefined
  return {
    ref: binding.sourceRef,
    verify() {
      check(isDeepStrictEqual(lookup.get(checkpointId, ctx.sessionId), binding))
      verifyPredecessor?.()
      verifyUndo?.()
    },
  }
}

async function capture(ctx: OwnerContext, target: Target) {
  const { relativePath, parentIdentity } = target
  const file = await ctx.objects.capture(ctx.root, relativePath)
  check((await safeFile(ctx.root, relativePath)).parentIdentity === parentIdentity)
  return file
}

async function checkIndex(ctx: OwnerContext, index: IndexRef) {
  check(isDeepStrictEqual(await captureIndex(ctx.root, ctx.repository, ctx.objects), index))
}

async function preflight(ctx: OwnerContext, targets: Target[], indexRef: string) {
  const batch = []
  for (const [ordinal, target] of targets.entries()) {
    const { relativePath, parentIdentity, before, expected, after, actor } = target
    check(isDeepStrictEqual(await capture(ctx, target), before))
    if (expected.exists && after !== null) check((await ctx.objects.put(after)) === expected.sha256)
    const id = randomUUID()
    const row = {
      id,
      sessionId: ctx.sessionId,
      workspaceId: ctx.workspaceId,
      kind: storedKind(actor),
      checkpointId: "checkpointId" in actor ? actor.checkpointId : null,
      runId: "runId" in actor ? actor.runId : null,
      generation: ctx.generation,
      toolCallId: "toolCallId" in actor ? actor.toolCallId : null,
      sourceId: "sourceId" in actor ? actor.sourceId : null,
      restoreId: "restoreId" in actor ? actor.restoreId : null,
      ordinal,
      relativePath,
      rootIdentity: ctx.root.identity,
      parentIdentity,
      indexRef,
      preRef: await saveRef(ctx, before),
      expectedRef: await saveRef(ctx, expected),
      observedRef: null as string | null,
      intent: JSON.stringify(actor),
      stagedName: `.omp-desktop-${id}.stage`,
      detachedName: `.omp-desktop-${id}.held`,
      stagedIdentity: null as string | null,
      state: "pending",
      createdAt: Date.now(),
    }
    const preHash = before.exists ? before.sha256 : "absent"
    const expectedHash = expected.exists ? expected.sha256 : "absent"
    check(preHash !== expectedHash)
    batch.push({ target, row, preHash, expectedHash })
  }
  return batch
}

type Receipt = {
  id: string
  relativePath: string
  rootIdentity: string
  parentIdentity: string
  preRef: string
  expectedRef: string
  indexRef: string
  stagedName: string
  detachedName: string
  state: string
  stagedIdentity: string | null
  observedRef: string | null
}

async function apply(
  ctx: OwnerContext,
  target: Target,
  row: Receipt,
  index: IndexRef,
  verify: () => void,
  sourceRef?: string,
) {
  const { db, root } = ctx
  const { id, relativePath, parentIdentity, rootIdentity } = row
  const { before, expected, actor } = target
  function record(
    state: Phase | "completed",
    stagedIdentity = row.stagedIdentity,
    observedRef = row.observedRef,
  ) {
    transaction(db, () => {
      verify()
      check(
        db
          .prepare(
            `UPDATE mutations SET state=?,stagedIdentity=?,observedRef=? WHERE id=? AND state=?`,
          )
          .run(state, stagedIdentity, observedRef, id, row.state).changes === 1,
      )
      Object.assign(row, { state, stagedIdentity, observedRef })
      if (state === "completed" && "restoreId" in actor) {
        check(
          db
            .prepare(`UPDATE restoreItems SET state='applied'
          WHERE restoreId=? AND relativePath=? AND state='pending'`)
            .run(actor.restoreId, relativePath).changes === 1,
        )
        db.prepare(`UPDATE restores SET state='completed' WHERE id=? AND state='pending'
          AND NOT EXISTS (SELECT 1 FROM restoreItems WHERE restoreId=restores.id AND state!='applied')`).run(
          actor.restoreId,
        )
      }
    })
  }
  // 원본을 점유한 동안에는 파일명으로 다시 열지 않고, 승인된 해시로 보관본을 검증한다.
  async function evidence() {
    verify()
    if (sourceRef) await ctx.objects.get(sourceRef)
    await ctx.objects.get(row.preRef)
    await ctx.objects.get(row.expectedRef)
    await ctx.objects.get(row.indexRef)
    if (before.exists) await ctx.objects.get(before.sha256)
    if (expected.exists) await ctx.objects.get(expected.sha256)
    await checkIndex(ctx, index)
  }
  verify()
  if (sourceRef) await ctx.objects.get(sourceRef)
  check(isDeepStrictEqual(await capture(ctx, target), before))
  const next = expected.exists
    ? { sha256: expected.sha256, bytes: await ctx.objects.get(expected.sha256) }
    : null
  verify()
  let active = true
  try {
    await mutate(
      ctx.helper,
      {
        kind: "write",
        id,
        root: root.displayPath,
        relativePath,
        rootIdentity,
        parentIdentity,
        previous: before.exists ? { identity: before.identity, sha256: before.sha256 } : null,
        next,
      },
      async (phase, identity) => {
        if (phase === "published") check((identity ?? null) === row.stagedIdentity)
        if (phase !== "ready") await evidence()
        check(active)
        record(phase, identity)
      },
    )
  } finally {
    active = false
  }
  await evidence()
  const actual = await capture(ctx, target)
  if (expected.exists)
    check(
      actual.exists &&
        actual.identity === row.stagedIdentity &&
        actual.sha256 === expected.sha256 &&
        actual.size === expected.size,
    )
  else check(!actual.exists)
  const observedRef = await saveRef(ctx, actual)
  const location = await safeFile(root, relativePath)
  check(location.parentIdentity === parentIdentity)
  for (const sibling of [row.stagedName, row.detachedName])
    check(!lstatSync(join(dirname(location.path), sibling), { throwIfNoEntry: false }))
  record("completed", row.stagedIdentity, observedRef)
}

export async function publish(ctx: OwnerContext, writes: readonly Write[]): Promise<string[]> {
  try {
    assertOwner(ctx)
    const first = writes[0]
    if (!first) throw new DesktopError("invalid")
    if (first.actor.kind === "rule-create") {
      const { consumeRuleCreation } = await import("../omp/project-rules")
      if (
        !consumeRuleCreation(ctx, first) ||
        ctx.sessionId !== null ||
        writes.length !== 1 ||
        writes[0] !== first ||
        first.relativePath !== "AGENTS.md" ||
        first.parentIdentity !== ctx.root.identity ||
        first.before.exists ||
        first.after === null
      )
        throw new DesktopError("denied")
    } else if (
      (first.actor.kind === "editor-save") !== (ctx.sessionId === null) ||
      (ctx.sessionId === null && (!first.before.exists || first.after === null))
    )
      throw new DesktopError("denied")
    const index = indexRef.parse(first.index)
    const targets = writes.map(authorize)
    const owner = targets[0]?.actor
    if (!owner || (!("restoreId" in owner) && targets.length !== 1))
      throw new DesktopError("invalid")
    const paths = new Set<string>(),
      changes = new Set<string>()
    const excluded = index.git
      ? index.entries
          .filter((e) => e.mode === "160000" || e.mode === "120000")
          .map((e) => e.relativePath.toUpperCase())
      : []
    for (const [i, target] of targets.entries()) {
      const { actor, relativePath } = target
      check(isDeepStrictEqual(index, writes[i]?.index))
      const path = relativePath.toUpperCase()
      check(!paths.has(path) && !excluded.some((p) => path === p || path.startsWith(`${p}/`)))
      paths.add(path)
      check(actor.kind === owner.kind)
      if ("restoreId" in actor && "restoreId" in owner) {
        check(
          actor.restoreId === owner.restoreId &&
            actor.checkpointId === owner.checkpointId &&
            actor.sourceId === owner.sourceId &&
            actor.restoreId !== actor.sourceId,
        )
        for (const change of actor.changeIds) {
          check(!changes.has(change))
          changes.add(change)
        }
      }
    }
    const { db } = ctx
    await checkIndex(ctx, index)
    const binding = await source(ctx, owner, targets, index)
    const batch = await preflight(ctx, targets, await saveRef(ctx, index))
    const ids = new Set<string>(batch.map(({ row }) => row.id))
    const open = db.prepare(`SELECT id,relativePath,restoreId FROM mutations
      WHERE (workspaceId=? OR rootIdentity=?) AND state NOT IN ('completed','cancelled')`)
    const edits =
      owner.kind !== "editor-save" &&
      db.prepare(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM editorDrafts WHERE rootIdentity=$root AND pathKey=$path) OR
      EXISTS (SELECT 1 FROM openEditor WHERE rootIdentity=$root AND pathKey=$path)`)
    function guard() {
      assertOwner(ctx)
      binding?.verify()
      if (edits) for (const path of paths) check(!edits.get({ root: ctx.root.identity, path }))
      for (const pending of open.all(ctx.workspaceId, ctx.root.identity)) {
        if (typeof pending.id === "string" && ids.has(pending.id)) continue
        // 중단된 복원의 이미 적용된 파일만 별도 승인을 거쳐 되돌릴 수 있다.
        if (
          owner?.kind !== "restore-undo" ||
          pending.restoreId !== owner.sourceId ||
          typeof pending.relativePath !== "string" ||
          paths.has(pending.relativePath.toUpperCase())
        )
          throw new DesktopError("conflict")
      }
    }
    transaction(db, () => {
      guard()
      if (owner.kind === "ai-write")
        check(
          !db
            .prepare(`SELECT 1 FROM mutations WHERE runId=? AND toolCallId=?`)
            .get(owner.runId, owner.toolCallId),
        )
      if ("restoreId" in owner) {
        check(!db.prepare("SELECT 1 FROM restores WHERE id=?").get(owner.restoreId))
        db.prepare("INSERT INTO restores(id,checkpointId,state) VALUES(?,?,'pending')").run(
          owner.restoreId,
          owner.checkpointId,
        )
      }
      const insert =
        db.prepare(`INSERT INTO mutations(id,sessionId,workspaceId,kind,checkpointId,runId,generation,
        toolCallId,sourceId,restoreId,ordinal,relativePath,rootIdentity,parentIdentity,indexRef,preRef,
        expectedRef,observedRef,intent,stagedName,detachedName,stagedIdentity,state,createdAt)
        VALUES ($id,$sessionId,$workspaceId,$kind,$checkpointId,$runId,$generation,$toolCallId,$sourceId,
        $restoreId,$ordinal,$relativePath,$rootIdentity,$parentIdentity,$indexRef,$preRef,$expectedRef,
        $observedRef,$intent,$stagedName,$detachedName,$stagedIdentity,$state,$createdAt)`)
      for (const { row, preHash, expectedHash } of batch) {
        insert.run(row)
        if (row.restoreId)
          db.prepare(`INSERT INTO restoreItems(restoreId,relativePath,preRef,preHash,expectedHash,state)
          VALUES(?,?,?,?,?,'pending')`).run(
            row.restoreId,
            row.relativePath,
            row.preRef,
            preHash,
            expectedHash,
          )
      }
    })
    const receipt = db.prepare("SELECT * FROM mutations WHERE id=?")
    const item = db.prepare(`SELECT 1 FROM restoreItems i JOIN restores r ON r.id=i.restoreId
      WHERE r.id=? AND r.checkpointId=? AND r.state='pending' AND i.relativePath=? AND i.preRef=?
      AND i.preHash=? AND i.expectedHash=? AND i.state=?`)
    function verify() {
      guard()
      for (const { row, preHash, expectedHash } of batch) {
        check(isDeepStrictEqual({ ...receipt.get(row.id) }, row))
        if (row.restoreId)
          check(
            !!item.get(
              row.restoreId,
              row.checkpointId,
              row.relativePath,
              row.preRef,
              preHash,
              expectedHash,
              row.state === "completed" ? "applied" : "pending",
            ),
          )
      }
    }
    for (const { row, target } of batch) await apply(ctx, target, row, index, verify, binding?.ref)
    return batch.map(({ row }) => row.id)
  } catch (error) {
    throw new DesktopError(error instanceof DesktopError ? error.code : "io")
  }
}
