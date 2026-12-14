import { z } from "zod"
import { settingsSchema } from "./settings"

export const errorCode = z.enum([
  "invalid",
  "denied",
  "notFound",
  "busy",
  "conflict",
  "stale",
  "unsupported",
  "profile",
  "cancelled",
  "timeout",
  "disconnected",
  "io",
])
export type ErrorCode = z.infer<typeof errorCode>
const failure = z.strictObject({
  requestId: z.uuid(),
  ok: z.literal(false),
  error: z.strictObject({
    code: errorCode,
    messageKey: z.string().max(80),
    retryable: z.boolean(),
  }),
})

export interface Operation<I, O> {
  channel: string
  request: z.ZodType<{ requestId: string; input: I }>
  response: z.ZodType<{ requestId: string; ok: true; data: O } | z.infer<typeof failure>>
}

export function operation<I, O>(
  channel: string,
  input: z.ZodType<I>,
  output: z.ZodType<O>,
): Operation<I, O> {
  return {
    channel,
    request: z.strictObject({ requestId: z.uuid(), input }),
    response: z.discriminatedUnion("ok", [
      z.strictObject({ requestId: z.uuid(), ok: z.literal(true), data: output }),
      failure,
    ]),
  }
}

export const quitBlocked = z.enum(["busy", "save", "system"])
export type QuitBlocked = z.infer<typeof quitBlocked>

const revision = z.int().nonnegative()
const preferences = z.strictObject({ revision, settings: settingsSchema, readOnly: z.boolean() })
export const appApi = {
  settingsTransfer: operation(
    "app:settingsTransfer",
    z.strictObject({ action: z.enum(["import", "export"]), revision }),
    preferences.extend({ applied: z.boolean(), changes: z.array(settingsSchema.keyof()) }),
  ),
  snapshot: operation("app:snapshot", z.strictObject({}), preferences),
  preferences: operation(
    "app:preferences",
    z.strictObject({ revision, patch: settingsSchema.omit({ schemaVersion: true }).partial() }),
    preferences,
  ),
}
