import { z } from "zod"
import { operation } from "./ipc"
import { disconnected } from "./session"

const count = z.int().nonnegative()
const id = z.uuid()
const title = z.string().max(4096)
const identifier = z.string().min(1).max(128)
const live = z.strictObject({
  provider: identifier,
  model: identifier,
  thinking: identifier.nullable(),
  input: count.nullable(),
  output: count.nullable(),
  context: z.strictObject({ tokens: count, window: z.int().positive() }).nullable(),
  agents: count.nullable(),
})
const subtotal = z.strictObject({
  count,
  incomplete: count,
  aborted: count,
  failed: count,
  input: count.nullable(),
  output: count.nullable(),
  cacheRead: count.nullable(),
  cacheWrite: count.nullable(),
  total: count.nullable(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable(),
  cost: z.number().nonnegative().nullable(),
  unknownCosts: count,
})
const report = z.strictObject({
  sources: z.array(
    z.strictObject({
      projectId: id,
      sessionId: id,
      title,
      readAt: count.nullable(),
      stale: z.boolean(),
    }),
  ),
  totals: z.strictObject({
    all: subtotal,
    sessions: z.array(subtotal.extend({ sessionId: id })),
    projects: z.array(subtotal.extend({ projectId: id })),
    providers: z.array(subtotal.extend({ provider: identifier.nullable() })),
  }),
})
export type LiveUsage = z.infer<typeof live>
export type UsageReport = z.infer<typeof report>
export type GroupUsage = z.infer<typeof subtotal>
export const usageApi = {
  live: operation("activity:live", disconnected, live),
  report: operation("activity:usage", disconnected, report),
}
