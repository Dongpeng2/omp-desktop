import { z } from "zod"
import type { Rpc } from "../omp/rpc"

const state = z.object({
  sessionId: z.string().min(1),
  isSettled: z.literal(true),
  isStreaming: z.literal(false).optional(),
  isCompacting: z.literal(false).optional(),
  hasPendingAsyncWork: z.literal(false).optional(),
  queuedMessageCount: z.literal(0).optional(),
  messageCount: z.int().nonnegative(),
})
const empty = z.object({ subagents: z.tuple([]) })

export async function settled(
  rpc: Pick<Rpc, "request">,
  ompSessionId: string,
  check: () => void,
  scan?: () => Promise<void>,
): Promise<boolean> {
  function request(command: string) {
    check()
    return rpc.request(command).catch((error: unknown) => {
      check()
      throw error
    })
  }

  function response<T>(schema: z.ZodType<T>, data: unknown) {
    check()
    return schema.safeParse(data).data
  }

  const before = response(state, await request("get_state"))
  if (!before || before.sessionId !== ompSessionId) return false
  if (!response(empty, await request("get_subagents"))) return false
  if (scan) await scan()
  const after = response(state, await request("get_state"))
  return after?.sessionId === ompSessionId && after.messageCount === before.messageCount
}
