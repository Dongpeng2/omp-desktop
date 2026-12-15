import { z } from "zod"
import { operation } from "./ipc"
import { disconnected } from "./session"

const label = z.string().min(1).max(1024)
const provider = z.strictObject({
  id: label,
  name: label,
  available: z.boolean(),
  authenticated: z.boolean(),
})
export type Provider = z.infer<typeof provider>
const model = z.strictObject({
  provider: label,
  id: label,
  name: label,
  reasoning: z.boolean(),
  input: z.array(z.enum(["text", "image", "audio"])).optional(),
  contextWindow: z.int().positive().nullish(),
  maxTokens: z.int().positive().nullish(),
})
export type Model = z.infer<typeof model>
export const catalogSchema = z.strictObject({
  providers: z.array(provider),
  models: z.array(model),
})
export type Catalog = z.infer<typeof catalogSchema>
export const catalogApi = operation("runtime:catalog", z.strictObject({}), catalogSchema)

const recordedRole = z.union([
  z.enum(["unset", "unknown", "unavailable"]),
  model.pick({ provider: true, id: true }).extend({ thinking: z.literal("low").optional() }),
])
const recordedLayer = z.strictObject({
  default: recordedRole,
  smol: recordedRole,
  slow: recordedRole,
  plan: recordedRole,
  advisor: recordedRole,
})
const recordedRoles = z.strictObject({ global: recordedLayer, project: recordedLayer })
export type RecordedRoles = z.infer<typeof recordedRoles>
export const recordedRolesApi = operation("runtime:recorded-roles", disconnected, recordedRoles)
