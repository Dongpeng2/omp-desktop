import { z } from "zod"
import { operation } from "./ipc"

const id = z.uuid().lowercase()
const target = z.strictObject({ projectId: id, workspaceId: id })
const path = z.string().min(1).max(32767)
const text = z.string().max(1024 * 1024)
const revision = z.int().nonnegative()
const key = target.extend({ handle: id, revision })
const file = z.strictObject({
  path,
  directory: z.boolean(),
  line: z.int().positive().optional(),
  column: z.int().positive().optional(),
  text: z.string().max(256).optional(),
})
const page = z.strictObject({
  items: z.array(file).max(100),
  skipped: z.int().nonnegative(),
  unsupported: z.int().nonnegative(),
  truncated: z.boolean(),
  next: id.optional(),
})
const scan = target.extend({ scanId: id })
const request = scan.extend({ cursor: id.optional() })
const document = z.strictObject({
  handle: id,
  relativePath: path,
  revision,
  original: text,
  edited: text,
  current: text,
  bom: z.boolean(),
  currentBom: z.boolean(),
  dirty: z.boolean(),
  conflict: z.boolean(),
})
export type FileTarget = z.infer<typeof target>
export type FileEntry = z.infer<typeof file>
export type FilePage = z.infer<typeof page>
export type DocumentView = z.infer<typeof document>
export type EditorKey = z.infer<typeof key>
export const retainedDraft = z.strictObject({
  draftId: id,
  revision: z.int().positive(),
  project: path,
  relativePath: path,
  updatedAt: z.int().nonnegative(),
  retired: z.boolean(),
})
export type RetainedDraft = z.infer<typeof retainedDraft>
export const filesApi = {
  retained: operation(
    "files:retained",
    z.strictObject({ cursor: id.optional() }),
    z.strictObject({ items: z.array(retainedDraft).max(8), next: id.optional() }),
  ),
  review: operation(
    "files:review",
    retainedDraft.pick({ draftId: true, revision: true }),
    z.enum(["open", "discarded"]),
  ),
  list: operation("files:list", request.extend({ folder: z.string().max(32767) }), page),
  search: operation("files:search", request.extend({ query: z.string().min(1).max(256) }), page),
  cancel: operation("files:cancel", scan, z.boolean()),
  pending: operation("files:pending", target, z.array(path)),
  read: operation("files:read", target.extend({ path }), document),
  draft: operation("files:draft", key.extend({ text }), revision),
  save: operation("files:save", key, document),
  editor: operation("files:editor", key, z.literal(true)),
  discard: operation("files:discard", key, z.literal(true)),
  close: operation("files:close", key, z.literal(true)),
}
