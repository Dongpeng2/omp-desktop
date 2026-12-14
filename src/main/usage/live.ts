import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { type Original, parseRow, check as verify } from "../omp/original"
import { type Rpc, RpcError } from "../omp/rpc"
import { identifier } from "./entry"

export type Live = {
  provider: string
  model: string
  thinking: string | null
  input: number | null
  output: number | null
  context: { tokens: number; window: number } | null
  /** get_subagents에 보고된 자식 수. */
  agents: number | null
}

const count = z.int().nonnegative()
const locator = z.object({ file: z.string().min(1) })
// 19.6.0·1의 getContextUsage는 창을 모를 때 창과 비율에 0을 보낸다.
const contextUsage = z
  .object({
    tokens: count,
    contextWindow: count,
    percent: z.number().nonnegative().optional(),
  })
  .refine(
    ({ tokens, contextWindow, percent }) =>
      percent === undefined || percent === (contextWindow ? (tokens / contextWindow) * 100 : 0),
  )
  .nullish()
const session = z.object({ sessionId: z.string(), sessionFile: z.string(), contextUsage })
const level = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"])
const state = session.extend({
  model: z.object({
    provider: z.string(),
    id: z.string(),
    api: z.string().optional(),
    reasoning: z.boolean().optional(),
    contextWindow: count.optional(),
  }),
  thinkingLevel: level.nullish(),
  configuredThinkingLevel: z.union([level, z.literal("auto")]).nullish(),
  isSettled: z.boolean(),
  isStreaming: z.boolean(),
  isCompacting: z.boolean(),
  hasPendingAsyncWork: z.boolean(),
  queuedMessageCount: count,
  messageCount: count,
})
const stats = session.extend({
  totalMessages: count,
  assistantMessages: count.optional(),
  tokensMissingCalls: count.optional(),
  tokens: z
    .object({
      input: count.nullish(),
      output: count.nullish(),
      reasoning: count.nullish(),
      cacheRead: count.nullish(),
      cacheWrite: count.nullish(),
      total: count.nullish(),
    })
    .nullish(),
})
const children = z.object({ subagents: z.array(z.object({ id: z.string().min(1) })).nullish() })

function reportedTokens({ tokens, tokensMissingCalls, assistantMessages }: z.infer<typeof stats>) {
  if (!tokens) return null
  const { input, output, reasoning, cacheRead, cacheWrite, total } = tokens
  verify(output == null || (reasoning ?? 0) <= output)
  const minimum = (input ?? 0) + (output ?? reasoning ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  verify(Number.isSafeInteger(minimum))
  const complete = input != null && output != null && cacheRead != null && cacheWrite != null
  if (total != null) verify(complete ? minimum === total : minimum <= total)
  // 빈 세션의 0과 달리 응답 뒤의 전부 0은 사용량 생략과 구별할 수 없다.
  return tokensMissingCalls || (assistantMessages && !minimum && !total) ? null : tokens
}

function context(before: z.infer<typeof state>, current: z.infer<typeof stats>) {
  const a = before.contextUsage
  const b = current.contextUsage
  if (a && b) verify(a.tokens === b.tokens && a.contextWindow === b.contextWindow)
  const window = before.model.contextWindow
  if (window !== undefined && (a || b)) verify(window === (a ?? b)?.contextWindow)
  return b?.contextWindow ? { tokens: b.tokens, window: b.contextWindow } : null
}

export async function live(
  rpc: Pick<Rpc, "request">,
  saved: Original,
  check: () => void,
): Promise<Live> {
  function request(command: string) {
    check()
    return rpc.request(command).catch((error: unknown) => {
      check()
      throw new RpcError(error instanceof RpcError ? error.code : "io")
    })
  }

  function response<T>(schema: z.ZodType<T>, data: unknown) {
    check()
    const result = schema.safeParse(data)
    verify(result.success)
    return result.data
  }

  const target = locator.safeParse(parseRow(saved.storeKey)).data
  verify(target)
  const before = response(state, await request("get_state"))
  verify(before.sessionId === saved.ompSessionId && before.sessionFile === target.file)
  const provider = identifier(before.model.provider)
  const model = identifier(before.model.id)
  verify(provider && model)
  const current = response(stats, await request("get_session_stats"))
  verify(
    current.sessionId === before.sessionId &&
      current.sessionFile === target.file &&
      current.totalMessages === before.messageCount,
  )
  const tokens = reportedTokens(current)
  const usage = context(before, current)
  const { subagents } = response(children, await request("get_subagents"))
  if (subagents) {
    const ids = new Set<string>()
    for (const { id } of subagents) ids.add(id)
    verify(ids.size === subagents.length)
  }
  const after = response(state, await request("get_state"))
  verify(isDeepStrictEqual(before, after))
  return {
    provider,
    model,
    thinking: before.thinkingLevel ?? null,
    input: tokens?.input ?? null,
    output: tokens?.output ?? null,
    context: usage,
    agents: subagents?.length ?? null,
  }
}
