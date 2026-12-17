import { z } from "zod"
import { operation } from "./ipc"

const id = z.uuid().lowercase()
const target = z.strictObject({ projectId: id, workspaceId: id })
const review = z.strictObject({ reviewId: id })
const inspected = target.extend(review.shape)
export const ruleNames = ["AGENTS.md", "WORKLOG.md", "DOCUMENTATION.md", "HANDOFF.md"] as const
const name = z.enum(ruleNames)
const key = z.enum(["tdd", "sdd", "log", "docs", "handoff"])
const keys = z
  .array(key)
  .min(1)
  .max(5)
  .refine((list) => new Set(list).size === list.length)
const document = z.strictObject({
  name,
  status: z.enum(["present", "missing", "name", "unreadable"]),
})
function ordered(files: { name: RuleDocument }[]) {
  let previous = -1
  for (const file of files) {
    const index = ruleNames.indexOf(file.name)
    if (index <= previous) return false
    previous = index
  }
  return true
}
const inspection = review.extend({
  documents: z.array(document).length(4).refine(ordered),
  warning: z.boolean(),
})
const text = z.string().max(1024 * 1024)
const change = z.discriminatedUnion("kind", [
  z.strictObject({ name, kind: z.enum(["create", "append"]), suggestion: text.min(1) }),
  z.strictObject({ name, kind: z.literal("unchanged") }),
  z.strictObject({
    name,
    kind: z.literal("blocked"),
    reason: z.enum(["name", "unreadable", "encoding", "size", "fence", "marker"]),
  }),
  z.strictObject({
    name: z.literal("AGENTS.md"),
    kind: z.literal("review"),
    blocked: z
      .array(name.exclude(["AGENTS.md"]))
      .min(1)
      .max(3)
      .refine((list) => new Set(list).size === list.length),
    suggestion: text,
  }),
])
const comparison = z.strictObject({
  readOnly: z.enum(["conflict", "unsupported"]).optional(),
  planId: id,
  files: z.array(change).min(1).max(4).refine(ordered),
})
const application = z.strictObject({ status: z.enum(["applied", "unchanged", "uncertain"]) })

export type RuleDocument = z.infer<typeof name>
export type RuleKey = z.infer<typeof key>
export type RuleInspection = z.infer<typeof inspection>
export type RuleChange = z.infer<typeof change>
export type RuleComparison = z.infer<typeof comparison>
export type RuleApplication = z.infer<typeof application>

export const rulesApi = {
  inspect: operation("rules:inspect", target, inspection),
  read: operation("rules:read", inspected.extend({ document: name }), z.strictObject({ text })),
  compare: operation("rules:compare", inspected.extend({ keys }), comparison),
  apply: operation("rules:apply", inspected.extend({ planId: id, document: name }), application),
  create: operation(
    "rules:create",
    inspected.extend({ planId: id, document: z.literal("AGENTS.md") }),
    application,
  ),
  close: operation("rules:close", review.extend({ planId: id.optional() }), z.null()),
}
