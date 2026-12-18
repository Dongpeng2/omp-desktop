import { z } from "zod"
import { operation } from "./ipc"
import { disconnected, scopeSchema } from "./session"

const link = z.union([disconnected, scopeSchema.omit({ sessionId: true })])
export type GitLink = z.infer<typeof link>
const id = z.uuid()
const delta = z.enum(["added", "deleted", "modified"])
const entry = z.strictObject({
  id,
  path: z.string().min(1).max(32767),
  staged: z.enum([...delta.options, "mode"]).optional(),
  unstaged: delta.optional(),
  untracked: z.literal(true).optional(),
  blocked: z.enum(["unsupported", "conflict"]).optional(),
})
export type GitEntry = z.infer<typeof entry>
const listing = z.union([
  z.strictObject({ local: z.literal(true) }),
  z.strictObject({
    revision: id,
    branch: z.string().min(1).max(4096).nullable(),
    files: z.array(entry).max(10000),
  }),
])
export type GitListing = z.infer<typeof listing>
const side = z.enum(["staged", "unstaged", "untracked"])
export type GitSide = z.infer<typeof side>
export const selection = z.strictObject({ link, revision: id, id, side })
export type GitSelection = z.infer<typeof selection>
const version = z
  .strictObject({ text: z.string().max(1024 * 1024), mode: z.enum(["100644", "100755"]) })
  .nullable()
const span = z.strictObject({ at: z.int().min(0).max(50_000), count: z.int().min(0).max(50_000) })
const diff = z.strictObject({
  comparisonId: id,
  before: version,
  after: version,
  blocks: z.array(z.strictObject({ id, before: span, after: span })).max(50_000),
})
export type GitDiff = z.infer<typeof diff>
const picked = {
  action: z.enum(["stage", "unstage"]),
  selection: z.union([z.literal("all"), z.array(id).min(1).max(50_000)]),
}
const previewRequest = selection.extend({ comparisonId: id, ...picked })
const limited = z.strictObject({ limit: z.enum(["size", "lines"]) })
const preview = z.strictObject({ path: entry.shape.path, ...picked, result: version })
export type GitPreviewRequest = z.infer<typeof previewRequest>
export type GitPreview = z.infer<typeof preview>
const branches = z.strictObject({
  detached: z.boolean(),
  items: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(4096),
        position: z.enum(["current", "other", "none"]),
        unborn: z.boolean(),
      }),
    )
    .max(1000),
})
export type GitBranches = z.infer<typeof branches>
const revision = z.strictObject({ link, revision: id })
const identity = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]+$/u)
export const localAuthor = z.strictObject({
  name: identity.refine((value) => value.trim() === value),
  email: identity.regex(/^[^\s@]+@[^\s@]+$/u),
})
const staged = z.strictObject({
  branch: z.string().min(1).max(4096).nullable(),
  files: z
    .array(z.strictObject({ path: entry.shape.path, staged: entry.shape.staged.unwrap() }))
    .max(10000),
  author: localAuthor.nullable(),
})
export type StagedReview = z.infer<typeof staged>

export const changesApi = {
  list: operation("changes:list", z.strictObject({ link }), listing),
  branches: operation("changes:branches", revision, branches),
  staged: operation("changes:staged", revision, staged),
  diff: operation("changes:diff", selection, diff),
  preview: operation("changes:preview", previewRequest, z.union([preview, limited])),
}
