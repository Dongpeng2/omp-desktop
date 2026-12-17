import { createHash } from "node:crypto"
import { type BigIntStats, lstatSync, realpathSync } from "node:fs"
import { open } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { transaction } from "../database"
import { DesktopError } from "../ipc"
import { captureIndex } from "./git-index"
import { mutate } from "./mutation"
import { safeFile, separate, validateName } from "./objects"
import {
  actor,
  assertOwner,
  type Expected,
  expected,
  type OwnerContext,
  readRef,
  saveRef,
  storedKind,
  type Write,
} from "./records"
import { verifyCheckpointSource } from "./snapshot"
import { entry, type FileRef, fileRef, indexRef } from "./types"

type Residue = "none" | "owned" | "unknown"
export type Observation = {
  id: string
  relativePath: string
  state: "before" | "after" | "detached" | "conflict"
  stage: Residue
  held: Residue
  before: FileRef
  expected: Expected
  current: FileRef
}

const journal = z.object({
  id: z.uuid().lowercase(),
  sessionId: z.string().nullable(),
  workspaceId: z.string(),
  projectId: z.string(),
  rootIdentity: entry.shape.identity,
  kind: z.string(),
  generation: z.string().min(1),
  ordinal: z.int().nonnegative(),
  checkpointId: z.uuid().nullable(),
  runId: z.string().nullable(),
  toolCallId: z.string().nullable(),
  sourceId: z.uuid().nullable(),
  restoreId: z.uuid().nullable(),
  preHash: z.string().nullable(),
  expectedHash: z.string().nullable(),
  checkpointRef: entry.shape.sha256.nullable(),
  checkpointRun: z.string().nullable(),
  checkpointState: z.string().nullable(),
  relativePath: z.string().min(1).max(32767),
  parentIdentity: entry.shape.identity,
  indexRef: entry.shape.sha256,
  preRef: entry.shape.sha256,
  expectedRef: entry.shape.sha256,
  observedRef: entry.shape.sha256.nullable(),
  intent: z.string(),
  stagedName: z.string(),
  detachedName: z.string(),
  stagedIdentity: entry.shape.identity.nullable(),
  state: z.enum(["pending", "ready", "prepared", "detached", "published", "conflict"]),
  createdAt: z.int(),
})

type Journal = z.infer<typeof journal>
// 확인 화면에 드러나지 않는 단계·원장·세대도 같은 관찰에 고정한다.
const evidence = new WeakMap<Observation, { row: Journal; generation: string }>()

function failure(error: unknown): never {
  if (error instanceof DesktopError) throw error
  if (error instanceof z.ZodError || error instanceof SyntaxError) throw new DesktopError("invalid")
  throw new DesktopError("io")
}

export function matchesReceipt(row: Record<string, unknown>, intent: Write["actor"]) {
  return (
    row.kind === storedKind(intent) &&
    (row.kind === "editor-save") === (row.sessionId === null) &&
    (intent.kind !== "rule-create" ||
      (row.relativePath === "AGENTS.md" && row.parentIdentity === row.rootIdentity)) &&
    ("restoreId" in intent || row.ordinal === 0) &&
    row.checkpointId === ("checkpointId" in intent ? intent.checkpointId : null) &&
    row.runId === ("runId" in intent ? intent.runId : null) &&
    row.toolCallId === ("toolCallId" in intent ? intent.toolCallId : null) &&
    row.sourceId === ("sourceId" in intent ? intent.sourceId : null) &&
    row.restoreId === ("restoreId" in intent ? intent.restoreId : null)
  )
}

function pending(ctx: OwnerContext, id: string) {
  assertOwner(ctx)
  separate(ctx.root, ctx.objects.directory)
  if (ctx.repository && ctx.repository !== ctx.root) separate(ctx.repository, ctx.objects.directory)
  const local = ctx.repository ?? ctx.root
  const row = ctx.db
    .prepare(`SELECT m.*,w.projectId,i.preHash,i.expectedHash,c.sourceRef AS checkpointRef,
      c.runId AS checkpointRun,c.state AS checkpointState FROM mutations m
    JOIN workspaces w ON w.id=m.workspaceId
    JOIN projects p ON p.id=w.projectId
    LEFT JOIN sessions owner ON owner.id=m.sessionId AND owner.workspaceId=m.workspaceId
    LEFT JOIN checkpoints c ON c.id=m.checkpointId
    LEFT JOIN runs run ON run.id=c.runId AND run.sessionId=m.sessionId
    LEFT JOIN restores r ON r.id=m.restoreId AND r.checkpointId=m.checkpointId AND r.state='pending'
    LEFT JOIN restoreItems i ON i.restoreId=r.id AND i.relativePath=m.relativePath AND i.preRef=m.preRef AND i.state='pending'
    WHERE m.id=? AND m.rootIdentity=? AND w.identity=m.rootIdentity
      AND (m.sessionId IS NULL OR owner.id IS NOT NULL)
      AND ((m.sessionId=? AND m.workspaceId=?) OR (? IS NULL AND w.rootKey=? AND w.displayPath=?
        AND p.rootKey=? AND p.displayPath=? AND (p.id=? OR p.trustedIdentity=?)))
      AND m.state NOT IN ('completed','cancelled') AND (m.restoreId IS NULL OR i.restoreId IS NOT NULL)
      AND (m.checkpointId IS NULL OR (run.id IS NOT NULL AND c.sourceRef IS NOT NULL))`)
    .get(
      id,
      ctx.root.identity,
      ctx.sessionId,
      ctx.workspaceId,
      ctx.sessionId,
      ctx.root.rootKey,
      ctx.root.displayPath,
      local.rootKey,
      local.displayPath,
      ctx.projectId,
      local.identity,
    )
  if (!row) throw new DesktopError("stale")
  const m = journal.parse(row)
  const intent = actor.parse(JSON.parse(m.intent))
  if (
    !matchesReceipt(m, intent) ||
    (intent.kind === "rule-create" && JSON.stringify(intent) !== m.intent) ||
    (intent.kind === "ai-write" && m.checkpointRun !== intent.runId) ||
    m.stagedName !== `.omp-desktop-${id}.stage` ||
    m.detachedName !== `.omp-desktop-${id}.held`
  )
    throw new DesktopError("invalid")
  if ("restoreId" in intent) {
    if (
      (m.checkpointState !== "completed" && m.checkpointState !== "interrupted") ||
      intent.restoreId === intent.sourceId ||
      new Set(intent.changeIds).size !== intent.changeIds.length ||
      (intent.kind === "restore" && intent.sourceId !== intent.checkpointId)
    )
      throw new DesktopError("invalid")
    if (
      intent.kind === "restore-undo" &&
      !ctx.db
        .prepare(`SELECT 1 FROM restores r
      JOIN restoreItems i ON i.restoreId=r.id AND i.state='applied'
      JOIN mutations source ON source.restoreId=r.id AND source.relativePath=i.relativePath AND source.preRef=i.preRef
      WHERE r.id=? AND r.checkpointId=? AND r.state IN ('completed','pending') AND i.relativePath=?
        AND source.sessionId=? AND source.workspaceId=? AND source.rootIdentity=? AND source.parentIdentity=?
        AND source.kind='restore' AND source.checkpointId=r.checkpointId AND source.sourceId=r.checkpointId
        AND source.state='completed' AND source.observedRef IS NOT NULL`)
        .get(
          intent.sourceId,
          intent.checkpointId,
          m.relativePath,
          m.sessionId,
          m.workspaceId,
          ctx.root.identity,
          m.parentIdentity,
        )
    )
      throw new DesktopError("stale")
  }
  return { row: m, intent }
}

function stamp(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mode}:${stat.nlink}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.birthtimeNs}`
}

// 일반 파일 경로 API는 예약 이름을 열지 않는다. 정해진 형제 이름만 읽고, 삭제는 도우미에 맡긴다.
async function residue(path: string, identity: string | null, ref: Expected): Promise<Residue> {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return "none"
  if (
    !ref.exists ||
    !stat.isFile() ||
    stat.nlink !== 1n ||
    !stat.ino ||
    !(stat.mode & 0o200n) ||
    ("mode" in ref && ref.mode !== Number(stat.mode)) ||
    `${stat.dev}:${stat.ino}` !== identity ||
    stat.size !== BigInt(ref.size) ||
    realpathSync.native(path) !== path
  )
    return "unknown"
  const file = await open(path, "r")
  try {
    const initial = stamp(stat)
    if (stamp(await file.stat({ bigint: true })) !== initial) return "unknown"
    const hash = createHash("sha256")
    for await (const bytes of file.createReadStream({ autoClose: false, end: ref.size }))
      hash.update(bytes)
    if (
      hash.digest("hex") !== ref.sha256 ||
      stamp(await file.stat({ bigint: true })) !== initial ||
      stamp(lstatSync(path, { bigint: true })) !== initial ||
      realpathSync.native(path) !== path
    )
      return "unknown"
    return "owned"
  } finally {
    await file.close()
  }
}

async function verifyBytes(ctx: OwnerContext, ref: Expected) {
  if (ref.exists && (await ctx.objects.get(ref.sha256)).length !== ref.size)
    throw new DesktopError("conflict")
}

// 파일을 관찰하지 못한 경우에도 현재 권한으로 확인한 원장의 상대 경로만 알린다.
export function recordedPath(ctx: OwnerContext, id: string) {
  const { relativePath } = pending(ctx, id).row
  for (const part of relativePath.split("/")) validateName(part)
  return relativePath
}

export async function inspectInterruption(ctx: OwnerContext, id: string): Promise<Observation> {
  return observe(ctx, id, false)
}

async function observe(ctx: OwnerContext, id: string, cleaned: boolean): Promise<Observation> {
  try {
    const { row: m, intent } = pending(ctx, id)
    const { relativePath, stagedIdentity } = m
    const { path, parentIdentity } = await safeFile(ctx.root, relativePath)
    if (m.parentIdentity !== parentIdentity) throw new DesktopError("stale")
    const before = await readRef(ctx, m.preRef, fileRef)
    const desired = await readRef(ctx, m.expectedRef, expected)
    const index = await readRef(ctx, m.indexRef, indexRef)
    if (m.checkpointId) {
      if (
        !m.sessionId ||
        !m.checkpointRef ||
        !m.checkpointRun ||
        !["ready", "completed", "interrupted"].includes(m.checkpointState ?? "")
      )
        throw new DesktopError("invalid")
      const point = await verifyCheckpointSource(
        { ...ctx, sessionId: m.sessionId, workspaceId: m.workspaceId, projectId: m.projectId },
        m.checkpointId,
        { sourceRef: m.checkpointRef, runId: m.checkpointRun },
      )
      const parent = relativePath.substring(0, relativePath.lastIndexOf("/"))
      const key = relativePath.toUpperCase()
      if (
        (parent &&
          !point.tree.directories.some(
            (d) => d.identity === parentIdentity && d.relativePath === parent,
          )) ||
        point.tree.excluded.some(
          (e) =>
            key === e.relativePath.toUpperCase() ||
            key.startsWith(`${e.relativePath.toUpperCase()}/`),
        ) ||
        point.tree.files.some(
          (f) => f.relativePath.toUpperCase() === key && f.relativePath !== relativePath,
        ) ||
        (point.index.git
          ? !index.git ||
            index.commonIdentity !== point.index.commonIdentity ||
            index.adminIdentity !== point.index.adminIdentity
          : index.git)
      )
        throw new DesktopError("denied")
    }
    const preHash = before.exists ? before.sha256 : "absent"
    const expectedHash = desired.exists ? desired.sha256 : "absent"
    const volume = ctx.root.identity.split(":")[0]
    const identities = [stagedIdentity, before.exists ? before.identity : null]
    if (
      preHash === expectedHash ||
      (intent.kind === "rule-create" && (before.exists || expectedHash !== intent.sha256)) ||
      (m.restoreId && (m.preHash !== preHash || m.expectedHash !== expectedHash)) ||
      (stagedIdentity && (!desired.exists || m.state === "pending")) ||
      (!stagedIdentity && desired.exists && m.state !== "pending" && m.state !== "conflict") ||
      (before.exists && before.identity === stagedIdentity) ||
      identities.some(
        (value) =>
          value &&
          (!value.startsWith(`${volume}:`) ||
            value.endsWith(":0") ||
            value === parentIdentity ||
            value === ctx.root.identity),
      )
    )
      throw new DesktopError("invalid")
    await verifyBytes(ctx, before)
    await verifyBytes(ctx, desired)
    if (index.git) {
      await verifyBytes(ctx, index.index)
      for (const item of index.entries) if (item.blob) await ctx.objects.get(item.blob)
    }
    const observed = m.observedRef && (await readRef(ctx, m.observedRef, fileRef))
    if (observed) await verifyBytes(ctx, observed)
    ctx.assertAccess()
    const actual = await captureIndex(ctx.root, ctx.repository, ctx.objects)
    ctx.assertAccess()
    const current = await ctx.objects.capture(ctx.root, relativePath)
    ctx.assertAccess()
    const stage = await residue(join(dirname(path), m.stagedName), stagedIdentity, desired)
    const held = await residue(
      join(dirname(path), m.detachedName),
      before.exists ? before.identity : null,
      before,
    )
    if (
      (await safeFile(ctx.root, relativePath)).parentIdentity !== parentIdentity ||
      !isDeepStrictEqual(m, pending(ctx, id).row)
    )
      throw new DesktopError("stale")
    let state: Observation["state"] = "conflict"
    if (
      (!observed || isDeepStrictEqual(current, observed)) &&
      isDeepStrictEqual(index, actual) &&
      stage !== "unknown" &&
      held !== "unknown"
    ) {
      if (
        held === "none" &&
        isDeepStrictEqual(current, before) &&
        (!stagedIdentity || stage === "owned" || cleaned) &&
        (m.state === "pending" ||
          m.state === "ready" ||
          m.state === "prepared" ||
          (m.state === "detached" && !before.exists))
      )
        state = "before"
      if (
        (m.state === "prepared" || m.state === "detached") &&
        !current.exists &&
        held === "owned" &&
        stage === (desired.exists ? "owned" : "none")
      )
        state = "detached"
      if (
        (m.state === "published" ||
          (m.state === "detached" && (!before.exists || held === "owned" || cleaned))) &&
        stage === "none" &&
        current.exists &&
        desired.exists &&
        current.mode & 0o200 &&
        current.identity === stagedIdentity &&
        current.sha256 === desired.sha256 &&
        current.size === desired.size
      )
        state = "after"
      // 삭제는 새 파일 ID가 없으므로 빈 경로만으로 적용을 추정할 수 없다.
      if (
        m.state === "published" &&
        before.exists &&
        !desired.exists &&
        !current.exists &&
        stage === "none"
      )
        state = "after"
    }
    const observation = Object.freeze({
      id,
      relativePath,
      before: Object.freeze(before),
      expected: Object.freeze(desired),
      current: Object.freeze(current),
      stage,
      held,
      state,
    })
    evidence.set(observation, { row: m, generation: ctx.generation })
    return observation
  } catch (error) {
    failure(error)
  }
}

export async function reattach(ctx: OwnerContext, previous: Observation): Promise<void> {
  const proof = evidence.get(previous)
  if (!proof || proof.generation !== ctx.generation) throw new DesktopError("stale")
  evidence.delete(previous)
  const { row, generation } = proof
  if (previous.state !== "detached" || !previous.before.exists || row.observedRef !== null)
    throw new DesktopError("conflict")
  try {
    const fresh = await inspectInterruption(ctx, row.id)
    if (!isDeepStrictEqual(fresh, previous)) throw new DesktopError("stale")
    function check(expected: Journal) {
      if (ctx.generation !== generation || !isDeepStrictEqual(pending(ctx, row.id).row, expected))
        throw new DesktopError("stale")
    }
    // prepared describes either side of the original detach. A kill after the
    // rename is now recognizable as the original, not a completed overwrite.
    transaction(ctx.db, () => {
      check(row)
      if (
        row.state === "detached" &&
        ctx.db
          .prepare(`UPDATE mutations SET state='prepared'
        WHERE id=? AND state='detached' AND observedRef IS NULL AND stagedIdentity IS ?`)
          .run(row.id, row.stagedIdentity).changes !== 1
      )
        throw new DesktopError("stale")
    })
    const prepared: Journal = { ...row, state: "prepared" }
    await mutate(
      ctx.helper,
      {
        kind: "reattach",
        id: row.id,
        root: ctx.root.displayPath,
        rootIdentity: ctx.root.identity,
        relativePath: row.relativePath,
        parentIdentity: row.parentIdentity,
        previous: previous.before,
        next: null,
      },
      async () => check(prepared),
    )
    check(prepared)
    const returned = await inspectInterruption(ctx, row.id)
    if (
      !isDeepStrictEqual(returned, {
        ...previous,
        state: "before",
        held: "none",
        current: previous.before,
      })
    )
      throw new DesktopError("conflict")
    await acknowledge(ctx, returned)
  } catch (error) {
    failure(error)
  }
}
export async function acknowledge(ctx: OwnerContext, previous: Observation): Promise<void> {
  const proof = evidence.get(previous)
  if (!proof || proof.generation !== ctx.generation) throw new DesktopError("stale")
  evidence.delete(previous)
  if (previous.state === "conflict" || previous.state === "detached")
    throw new DesktopError("conflict")
  const { row: m, generation } = proof
  function check() {
    if (ctx.generation !== generation || !isDeepStrictEqual(m, pending(ctx, m.id).row))
      throw new DesktopError("stale")
  }
  try {
    check()
    const applied = previous.state === "after"
    const { path, parentIdentity } = await safeFile(ctx.root, m.relativePath)
    if (parentIdentity !== m.parentIdentity) throw new DesktopError("stale")
    // clean은 잔여물만 잠근다. 별도 대상의 외부 편집은 각 GO와 DB 확정 직전에도 검사한다.
    function revision() {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      return stat && stamp(stat)
    }
    const target = revision()
    function confirm() {
      check()
      if (revision() !== target) throw new DesktopError("stale")
    }
    const observedRef = m.observedRef ?? (applied ? await saveRef(ctx, previous.current) : m.preRef)
    const fresh = await inspectInterruption(ctx, m.id)
    if (!isDeepStrictEqual(previous, fresh)) throw new DesktopError("stale")
    confirm()
    if (fresh.held === "owned" || fresh.stage === "owned") {
      const parent = m.relativePath.slice(0, m.relativePath.lastIndexOf("/") + 1)
      const name = applied ? m.detachedName : m.stagedName
      const ref = applied ? fresh.before : fresh.expected
      const identity = applied && fresh.before.exists ? fresh.before.identity : m.stagedIdentity
      if (!ref.exists || !identity) throw new DesktopError("conflict")
      await mutate(
        ctx.helper,
        {
          kind: "clean",
          id: m.id,
          root: ctx.root.displayPath,
          rootIdentity: ctx.root.identity,
          relativePath: parent + name,
          parentIdentity: m.parentIdentity,
          previous: { identity, sha256: ref.sha256 },
          next: null,
        },
        async () => confirm(),
      )
      const result = await observe(ctx, m.id, true)
      if (!isDeepStrictEqual(result, { ...fresh, stage: "none", held: "none" }))
        throw new DesktopError("conflict")
    }
    transaction(ctx.db, () => {
      confirm()
      ctx.db
        .prepare("UPDATE mutations SET state=?,observedRef=? WHERE id=?")
        .run(applied ? "completed" : "cancelled", observedRef, m.id)
      if (m.restoreId) {
        ctx.db
          .prepare("UPDATE restoreItems SET state=? WHERE restoreId=? AND relativePath=?")
          .run(applied ? "applied" : "cancelled", m.restoreId, m.relativePath)
        ctx.db
          .prepare(`UPDATE restores SET state='completed' WHERE id=?
          AND NOT EXISTS (SELECT 1 FROM restoreItems WHERE restoreId=restores.id AND state NOT IN ('applied','cancelled'))
          AND NOT EXISTS (SELECT 1 FROM mutations WHERE restoreId=restores.id AND state NOT IN ('completed','cancelled'))`)
          .run(m.restoreId)
      }
    })
  } catch (error) {
    failure(error)
  }
}
