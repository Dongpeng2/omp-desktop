import { z } from "zod"
import { operation } from "./ipc"
import { scopeSchema } from "./session"

const id = z.uuid()
const path = z.string().min(1).max(32767)
const count = z.int().nonnegative()
const link = scopeSchema.extend({ generation: id })
const revision = z
  .strictObject({ size: count, sha256: z.string().regex(/^[0-9a-f]{64}$/) })
  .nullable()
const source = z.strictObject({
  id,
  kind: z.enum(["checkpoint", "undo"]),
  createdAt: count,
  interrupted: z.boolean(),
  files: count,
})
const block = z.strictObject({
  id: id.optional(),
  beforeLine: count,
  afterLine: count,
  before: z.string(),
  after: z.string(),
})
const excerpt = z
  .string()
  .max(64 * 1024)
  .optional()
const change = z.strictObject({
  path,
  id: id.optional(),
  editorBlocked: z.literal(true).optional(),
  before: revision,
  after: revision,
  current: revision,
  binary: z.boolean(),
  blocks: z.array(block),
  beforeText: excerpt,
  afterText: excerpt,
  currentText: excerpt,
})
const excluded = z.strictObject({
  path,
  reason: z.enum(["git", "repository", "link", "volume", "reserved", "special"]),
})
const preview = z.strictObject({
  previewId: id,
  undo: z.boolean(),
  indexChanged: z.boolean(),
  changes: z.array(change),
  conflicts: z.array(path),
  excluded: z.array(excluded),
})
const interruption = z.discriminatedUnion("state", [
  z.strictObject({ id, path, state: z.literal("unavailable") }),
  z.strictObject({
    id,
    path,
    state: z.enum(["before", "after", "detached", "conflict"]),
    before: revision,
    expected: revision,
    current: revision,
    unknownResidue: z.boolean(),
  }),
])
const listing = z.strictObject({
  items: z.array(source),
  interruptions: z.array(interruption),
  workspaceBlocked: z.literal(true).optional(),
})
const location = scopeSchema.omit({ sessionId: true })
const workspaceReview = z.strictObject({ generation: id, interruptions: z.array(interruption) })
export type WorkspaceReview = z.infer<typeof workspaceReview>
const outcome = z.strictObject({
  applied: z.array(path),
  skipped: z.array(path),
  conflicts: z.array(path),
})
export type RecoverySession = z.infer<typeof link>
export type Changes = z.infer<typeof preview>
export type RecoveryList = z.infer<typeof listing>
export type Restored = z.infer<typeof outcome>
export const checkpointApi = {
  pending: operation("checkpoint:pending", location, workspaceReview),
  resolve: operation("checkpoint:resolve", location.extend({ generation: id, id }), z.null()),
  list: operation("checkpoint:list", link, listing),
  preview: operation("checkpoint:preview", link.extend({ sourceId: id }), preview),
  restore: operation(
    "checkpoint:restore",
    link.extend({ previewId: id, changeIds: z.array(id).nonempty() }),
    outcome,
  ),
  acknowledge: operation("checkpoint:acknowledge", link.extend({ id }), z.null()),
}
