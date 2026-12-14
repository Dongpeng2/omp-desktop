import { z } from "zod"
import { catalogSchema } from "./catalog"
import { errorCode, operation } from "./ipc"
import { approvalMode } from "./runtime"
import { disconnected, draft, pageSchema, sessionSchema } from "./session"
import { plan, proposal, toolAnswer, tools } from "./tools"

const link = disconnected
export type SessionKey = z.infer<typeof link>
const id = z.uuid()
const text = draft.shape.body
const revision = draft.shape.revision
export type Draft = z.infer<typeof draft>
export const receipt = link.extend({ revision })
export type Receipt = z.infer<typeof receipt>
const kind = z.enum(["prompt", "steer", "followUp"])
export type Delivery = z.infer<typeof kind>
export type Finish = "completed" | "aborted" | "error"
const phase = z.enum([
  "idle",
  "starting",
  "running",
  "stopping",
  "completed",
  "aborted",
  "error",
  "unknown",
])
export type ChatPhase = z.infer<typeof phase>
const model = catalogSchema.shape.models.element.pick({ provider: true, id: true })
export type ModelChoice = z.infer<typeof model>
const thinking = z.string().min(1).max(128).optional()
const options = z.strictObject({
  model,
  models: catalogSchema.shape.models,
  thinking,
  levels: z.array(z.string().min(1).max(128)).max(64),
  confirmed: z.boolean(),
})
export type Options = z.infer<typeof options>
const waiting = z.strictObject({
  id,
  kind: kind.exclude(["prompt"]),
  body: text,
  removable: z.boolean(),
})
export type Waiting = z.infer<typeof waiting>
export const held = z.strictObject({
  id,
  runId: id,
  kind,
  body: text,
  reason: z.enum(["unknown", "removed", "returned", "rejected"]),
})
export type Held = z.infer<typeof held>
const seq = z.int().nonnegative()
const state = link.extend({
  seq,
  phase,
  runId: id.optional(),
  queue: z.array(waiting),
  held: z.array(held),
  messages: z.array(pageSchema.shape.messages.element),
  stream: z
    .string()
    .max(64 * 1024 * 1024)
    .optional(),
  warning: errorCode.optional(),
  tools: tools.optional(),
})
export type ChatState = z.infer<typeof state>
const selected = link.extend({ model, thinking })
export const sendSchema = selected.extend({
  mode: approvalMode,
  kind,
  runId: id.optional(),
  ...draft.shape,
})
export type Send = z.infer<typeof sendSchema>
const active = link.extend({ runId: id })
const implement = selected.extend({ mode: approvalMode, id, planRevision: seq, revision })
export type Implement = z.infer<typeof implement>
export const chatApi = {
  view: operation("chat:view", link, z.strictObject({ chat: state, options: options.optional() })),
  choose: operation("chat:choose", selected, options),
  answer: operation("chat:answer", active.extend({ id, value: toolAnswer }), z.null()),
  forget: operation("chat:forget", link, z.null()),
  editPlan: operation(
    "chat:editPlan",
    link.extend({ revision: seq, proposal: proposal.nullable() }),
    z.null(),
  ),
  review: operation("chat:review", link.extend({ revision: seq }), z.strictObject({ id, plan })),
  cancelReview: operation("chat:cancelReview", link.extend({ id }), z.null()),
  implement: operation(
    "chat:implement",
    implement,
    z.strictObject({ draft, problem: errorCode.optional() }),
  ),
  send: operation("chat:send", sendSchema, z.strictObject({ runId: id, draft })),
  remove: operation("chat:remove", active.extend({ id }), state),
  stop: operation("chat:stop", active, state),
  resolve: operation(
    "chat:resolve",
    link.extend({ id, revision, action: z.enum(["take", "discard"]) }),
    z.strictObject({ draft, chat: state }),
  ),
  flushed: operation(
    "chat:flushed",
    z.strictObject({ id, ok: z.boolean(), editor: receipt.nullable() }),
    z.null(),
  ),
}
export const chatUpdate = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("state"), chat: state }),
  active.extend({ type: z.literal("delta"), seq, delta: z.string().max(64 * 1024 * 1024) }),
  link.extend({ type: z.literal("summary"), seq, state: sessionSchema.shape.state }),
])
export type ChatUpdate = z.infer<typeof chatUpdate>
export const flushRequest = z.strictObject({ id, release: z.boolean() })
