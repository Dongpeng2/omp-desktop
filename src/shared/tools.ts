import { z } from "zod"
import { errorCode } from "./ipc"
import { question } from "./question"
import { todoPhases } from "./todo"

export const toolMode = z.enum(["plan", "implement"])
const id = z.uuid()
const path = z.string().min(1).max(1024)
const content = z.string().max(1024 * 1024)
const callName = z.enum(["ask", "desk_read", "desk_change", "desk_plan", "desk_todo"])
const timing = z.int().nonnegative()
const call = z.strictObject({
  id,
  name: callName,
  target: path.optional(),
  started: timing,
  ended: timing.optional(),
  status: z.enum(["running", "waiting", "done", "failed", "cancelled", "unverified"]),
  input: z
    .string()
    .max(6 * 1024 * 1024)
    .optional(),
  output: z
    .string()
    .max(256 * 1024)
    .optional(),
  problem: errorCode.optional(),
  applied: z
    .strictObject({
      path,
      before: z.string().length(64).nullable(),
      after: z.string().length(64).nullable(),
    })
    .optional(),
})
export type ToolCall = z.infer<typeof call>
const request = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("question"), id, question }),
  z.strictObject({
    kind: z.literal("permission"),
    id,
    call: id,
    options: z.array(z.string().min(1).max(200)).length(3),
  }),
  z.strictObject({ kind: z.literal("read"), id, path, hash: z.string().length(64) }),
  z.strictObject({
    kind: z.literal("write"),
    id,
    path,
    before: content.nullable(),
    after: content.nullable(),
  }),
])
export type ToolRequest = z.infer<typeof request>
const field = z.union([z.string().max(4096), z.array(z.string().max(512)).max(64), z.number()])
export const toolAnswer = z.union([
  z.null(),
  z.enum(["Approve", "Deny", "Remember"]),
  z.record(z.string().max(80), field),
])
export type ToolAnswer = z.infer<typeof toolAnswer>
export const proposal = z.strictObject({
  goal: z.string().min(1).max(1024),
  steps: z.array(z.string().min(1).max(2048)).min(1).max(64),
})
export const plan = proposal.extend({
  revision: z.int().positive(),
  text: z.string().max(144 * 1024),
})
export type Plan = z.infer<typeof plan>
export const tools = z.strictObject({
  mode: toolMode,
  calls: z.array(call).max(256),
  requests: z.array(request).max(256),
  todos: todoPhases,
  plan: plan.optional(),
  problem: errorCode.optional(),
  remembered: z.boolean(),
})
export type ToolState = z.infer<typeof tools>
