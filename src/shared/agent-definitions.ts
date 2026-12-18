import { z } from "zod"
import { operation } from "./ipc"

const source = z.strictObject({ id: z.uuid(), scope: z.enum(["project", "user"]) })
const summary = z.discriminatedUnion("status", [
  source.extend({
    status: z.enum(["listed", "shadows", "shadowed", "duplicate", "uncertain"]),
    name: z.string().min(1),
    description: z.string().min(1),
    declaresEmptyTools: z.boolean(),
  }),
  source.extend({ status: z.literal("malformed"), fallbackPossible: z.literal(true) }),
  source.extend({ status: z.literal("unsupported") }),
])
export type AgentSummary = z.infer<typeof summary>
export const agentDefinitionsApi = operation(
  "runtime:agent-definitions",
  z.strictObject({}),
  z.array(summary).max(256),
)
const text = z.string().max(1048576)
const opened = z.strictObject({
  body: text,
  editableBody: z.boolean(),
  editableDescription: z.boolean(),
})
export type AgentDefinitionBody = z.infer<typeof opened>
export const agentDefinitionBodyApi = operation(
  "runtime:agent-definition-body",
  z.strictObject({ id: z.uuid() }),
  opened,
)

export function validAgentText(value: string, field: "description" | "body"): boolean {
  if (value.length > 1048576 || !value.isWellFormed()) return false
  if (field === "description" && (!value.trim() || /[\n\t]/.test(value))) return false
  return !/[[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]--[\t\n]]/v.test(value)
}

const proposal = z
  .strictObject({
    id: z.uuid(),
    description: text.refine((value) => validAgentText(value, "description")).optional(),
    body: text.refine((value) => validAgentText(value, "body")).optional(),
  })
  .refine(({ description, body }) => description !== undefined || body !== undefined)
const delta = z.strictObject({ removed: text, added: text })
const diff = z
  .strictObject({
    description: delta.optional(),
    body: delta.extend({ startLine: z.int().positive() }).optional(),
  })
  .refine(({ description, body }) => description !== undefined || body !== undefined)
export type AgentDefinitionProposal = z.infer<typeof proposal>
export type AgentDefinitionDiff = z.infer<typeof diff>
export const compareAgentDefinitionApi = operation(
  "runtime:compare-agent-definition",
  proposal,
  diff,
)

export const previewAgentDefinitionDeleteApi = operation(
  "runtime:preview-agent-definition-delete",
  z.strictObject({ id: z.uuid() }),
  z.strictObject({ userSameName: z.boolean() }),
)

export const closeAgentDefinitionsApi = operation(
  "runtime:close-agent-definitions",
  z.strictObject({}),
  z.null(),
)
