import { z } from "zod"
import { selection as gitSelection } from "./changes"
import { operation } from "./ipc"
import { disconnected, draft } from "./session"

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
const point = z.int().positive()
const codeSelection = z.strictObject({
  source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("editor"), path, handle: id, revision }),
    gitSelection.omit({ link: true }).extend({
      kind: z.literal("git"),
      path,
      comparisonId: id,
      blockId: id,
      version: z.enum(["before", "after"]),
      page: z.int().nonnegative(),
    }),
  ]),
  range: z.strictObject({
    start: z.int().nonnegative(),
    end: point,
    expected: text.min(1),
    startLine: point,
    startColumn: point,
    endLine: point,
    endColumn: point,
  }),
})
export type CodeSelection = z.infer<typeof codeSelection>
const feedback = codeSelection.extend({ comment: text.refine((value) => !!value.trim()) })
export type CodeFeedback = z.infer<typeof feedback>
const attempt = z.strictObject({ link: disconnected, operation: id, revision })
const codeRequest = z.discriminatedUnion("action", [
  attempt.extend({ action: z.literal("append"), ...feedback.shape }),
  attempt.extend({ action: z.literal("check") }),
])
export type CodeRequest = z.infer<typeof codeRequest>
const codeResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("unchanged") }),
  z.strictObject({ status: z.literal("appended"), attachmentId: id, draft }),
])
export type CodeResult = z.infer<typeof codeResult>

export const skillName = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
const skillFolders = z
  .strictObject({
    names: z.array(z.string().regex(skillName)).max(128),
    hidden: z.int().min(0).max(128),
  })
  .refine(({ names, hidden }) => names.length + hidden <= 128)

const mcpCounts = z.strictObject({
  stdio: revision,
  http: revision,
  sse: revision,
  invalid: revision,
  disabled: revision,
})
export type McpCounts = z.infer<typeof mcpCounts>

export const filesApi = {
  inspectMcp: operation("files:inspectMcp", target, mcpCounts.nullable()),
  skills: operation("files:skills", target, skillFolders.safeExtend({ inspectionId: id })),
  profileSkills: operation("files:profileSkills", z.strictObject({}), skillFolders),
  selection: operation("files:selection", codeRequest, codeResult),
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
  read: operation("files:read", target.extend({ path, inspectionId: id.optional() }), document),
  draft: operation("files:draft", key.extend({ text }), revision),
  save: operation("files:save", key, document),
  editor: operation("files:editor", key, z.literal(true)),
  discard: operation("files:discard", key, z.literal(true)),
  close: operation("files:close", key, z.literal(true)),
}
