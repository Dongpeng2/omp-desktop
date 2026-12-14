import { z } from "zod"
import { operation } from "./ipc"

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
  contextWindow: z.int().positive().optional(),
  maxTokens: z.int().positive().optional(),
})
export type Model = z.infer<typeof model>
export const catalogSchema = z.strictObject({
  providers: z.array(provider),
  models: z.array(model),
})
export type Catalog = z.infer<typeof catalogSchema>
export const catalogApi = operation("runtime:catalog", z.strictObject({}), catalogSchema)
