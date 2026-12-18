import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { DesktopError } from "../ipc"
import { inspectRoot, type Root } from "../paths"
import type { Objects } from "./objects"
import { type FileRef, type IndexRef, indexRef, tree } from "./types"

const id = z.string().min(1).max(256)
const hash = z.string().regex(/^[0-9a-f]{64}$/)
export const manifest = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  projectId: id,
  workspaceId: id,
  sessionId: id,
  runId: id,
  generation: id,
  rootIdentity: z.string().regex(/^\d+:\d+$/),
  index: indexRef,
  tree,
})
export type Manifest = z.infer<typeof manifest>
export type Context = {
  db: DatabaseSync
  objects: Objects
  helper: { path: string; sha256: string }
  root: Root
  repository: Root | undefined
  projectId: string
  workspaceId: string
  sessionId: string
  generation: string
  assertAccess: () => void
}
export type WorkspaceContext = Omit<Context, "sessionId"> & { sessionId: null }
export type OwnerContext = Context | WorkspaceContext

export function editorOccupancy(db: DatabaseSync) {
  return db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM editorDrafts WHERE rootIdentity=$root AND pathKey=$path) OR
    EXISTS (SELECT 1 FROM openEditor WHERE rootIdentity=$root AND pathKey=$path)`)
}

export const expected = z.discriminatedUnion("exists", [
  z.strictObject({ exists: z.literal(false) }),
  z.strictObject({ exists: z.literal(true), sha256: hash, size: z.int().nonnegative() }),
])
export type Expected = z.infer<typeof expected>
const restore = z.strictObject({
  checkpointId: z.uuid(),
  sourceId: z.uuid(),
  restoreId: z.uuid(),
  changeIds: z.array(z.uuid()).nonempty(),
})
export const actor = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("ai-write"),
    checkpointId: z.uuid(),
    runId: id,
    toolCallId: id,
    callId: id,
    argsHash: hash,
  }),
  z.strictObject({ kind: z.literal("editor-save"), draftId: id, revision: z.int().nonnegative() }),
  z.strictObject({
    kind: z.literal("rule-create"),
    reviewId: z.uuid(),
    planId: z.uuid(),
    sha256: hash,
  }),
  restore.extend({ kind: z.literal("restore") }),
  restore.extend({ kind: z.literal("restore-undo") }),
])
export type Write = {
  actor: z.infer<typeof actor>
  relativePath: string
  parentIdentity: string
  before: FileRef
  after: Buffer | null
  index: IndexRef
}

// 저장소에서는 대화가 없는 편집으로 분류하되, 구버전 판독기가 모르는 생성 의도는 그대로 남긴다.
export function storedKind(intent: Write["actor"]) {
  return intent.kind === "rule-create" ? "editor-save" : intent.kind
}

export function assertScope(ctx: Context) {
  if (!ctx.sessionId) throw new DesktopError("denied")
  assertOwner(ctx)
}

export function assertOwner(ctx: OwnerContext) {
  ctx.assertAccess()
  const { root, repository } = ctx
  const row = ctx.db
    .prepare(`SELECT p.rootKey, p.displayPath, p.trustedIdentity
    FROM workspaces w
    JOIN projects p ON p.id=w.projectId
    JOIN workspaces own ON own.projectId=p.id AND own.kind='local' AND own.retiredAt IS NULL
    WHERE (? IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.id=? AND s.workspaceId=w.id))
      AND w.id=? AND p.id=? AND p.retiredAt IS NULL AND w.retiredAt IS NULL
      AND w.rootKey=? AND w.displayPath=? AND w.identity=? AND own.rootKey=p.rootKey
      AND own.displayPath=p.displayPath AND own.identity=p.trustedIdentity`)
    .get(
      ctx.sessionId,
      ctx.sessionId,
      ctx.workspaceId,
      ctx.projectId,
      root.rootKey,
      root.displayPath,
      root.identity,
    )
  const local = repository ?? root
  if (
    !row ||
    row.rootKey !== local.rootKey ||
    row.displayPath !== local.displayPath ||
    row.trustedIdentity !== local.identity
  )
    throw new DesktopError("denied")
  for (const expected of local === root ? [root] : [root, local]) {
    const actual = inspectRoot(expected.displayPath)
    if (
      actual.identity !== expected.identity ||
      actual.displayPath !== expected.displayPath ||
      actual.rootKey !== expected.rootKey
    )
      throw new DesktopError("stale")
  }
}

export async function readRef<T>(ctx: OwnerContext, ref: string, schema: z.ZodType<T>): Promise<T> {
  const data = await ctx.objects.get(ref)
  try {
    const value = JSON.parse(data.toString("utf8"))
    if (!data.equals(Buffer.from(JSON.stringify(value)))) throw new DesktopError("conflict")
    return schema.parse(value)
  } catch {
    throw new DesktopError("conflict")
  }
}

export function saveRef(ctx: OwnerContext, value: unknown): Promise<string> {
  return ctx.objects.put(Buffer.from(JSON.stringify(value)))
}
