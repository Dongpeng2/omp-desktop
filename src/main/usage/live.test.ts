import { expect, test, vi } from "vitest"
import { DesktopError } from "../ipc"
import { RpcError } from "../omp/rpc"
import { live } from "./live"

const sessionId = "018f260a-4497-7000-8000-000000000001"
const sessionFile = `C:\\fixture\\${sessionId}.jsonl`
const saved = {
  ompSessionId: sessionId,
  storeKey: JSON.stringify({ file: sessionFile, parent: "parent", identity: "file" }),
  title: "private",
}
const contextUsage = { tokens: 111, contextWindow: 64000, percent: 0.1734375 }
const state = {
  sessionId,
  sessionFile,
  model: { provider: "vllm", id: "alpha", contextWindow: 64000 },
  thinkingLevel: "off",
  isSettled: false,
  isStreaming: false,
  isCompacting: false,
  hasPendingAsyncWork: true,
  queuedMessageCount: 0,
  messageCount: 2,
  contextUsage,
  systemPrompt: "private",
}
const stats = {
  sessionId,
  sessionFile,
  totalMessages: 2,
  tokens: { input: 100, output: 17, cacheRead: 9, cacheWrite: 2, reasoning: 3, total: 128 },
  contextUsage,
}
const children = { subagents: [{ id: "one", status: "running", task: "private" }] }

function source(
  before: unknown = state,
  totals: unknown = stats,
  agents: unknown = children,
  after: unknown = before,
) {
  const responses = [before, totals, agents, after]
  return { request: vi.fn(async (_command: string) => responses.shift()) }
}

test("R07-AC1 현재 가지의 보고값과 자식 수만 돌려주고 캐시·추론을 다시 더하지 않는다", async () => {
  const rpc = source()
  await expect(live(rpc, saved, vi.fn())).resolves.toStrictEqual({
    provider: "vllm",
    model: "alpha",
    thinking: "off",
    input: 100,
    output: 17,
    context: { tokens: 111, window: 64000 },
    agents: 1,
  })
  expect(rpc.request.mock.calls).toEqual([
    ["get_state"],
    ["get_session_stats"],
    ["get_subagents"],
    ["get_state"],
  ])
})

test("R07-AC1 저장한 대상과 다른 세션 ID·파일을 각 응답에서 거부한다", async () => {
  for (const mismatch of [{ sessionId: "other" }, { sessionFile: "other.jsonl" }]) {
    for (const rpc of [
      source({ ...state, ...mismatch }),
      source(state, { ...stats, ...mismatch }),
      source(state, stats, children, { ...state, ...mismatch }),
    ])
      await expect(live(rpc, saved, vi.fn())).rejects.toMatchObject({ code: "conflict" })
  }
  const rpc = source()
  await expect(live(rpc, { ...saved, storeKey: "private" }, vi.fn())).rejects.toThrow(/^conflict$/)
  expect(rpc.request).not.toHaveBeenCalled()
})

test("R07-AC1 조회 중 모델·추론·세션 상태 전환이 있으면 응답을 합치지 않는다", async () => {
  for (const patch of [
    { model: { ...state.model, provider: "bench" } },
    { model: { ...state.model, id: "beta" } },
    { model: { ...state.model, api: "openai-completions" } },
    { thinkingLevel: "medium" },
    { configuredThinkingLevel: "auto" },
    { isStreaming: true },
    { isSettled: true },
    { isCompacting: true },
    { hasPendingAsyncWork: false },
    { queuedMessageCount: 1 },
    { messageCount: 3 },
  ]) {
    const rpc = source(state, stats, children, { ...state, ...patch })
    await expect(live(rpc, saved, vi.fn())).rejects.toMatchObject({ code: "conflict" })
  }
  await expect(
    live(source(state, { ...stats, totalMessages: 1 }), saved, vi.fn()),
  ).rejects.toMatchObject({ code: "conflict" })
})

test("R07-AC1 세대 만료 후 요청을 이어 가지 않고 마지막 늦은 성공도 폐기한다", async () => {
  for (const boundary of [0, 1, 2, 3, 4]) {
    const rpc = source()
    const read = live(rpc, saved, () => {
      if (rpc.request.mock.calls.length >= boundary) throw new DesktopError("stale")
    })
    await expect(read).rejects.toMatchObject({ code: "stale" })
    expect(rpc.request).toHaveBeenCalledTimes(boundary)
  }
})

test("R07-AC1 실패 응답에서도 세대를 검사하고 연결 종료·조회 예외 원문을 노출하지 않는다", async () => {
  const disconnected = source()
  disconnected.request.mockRejectedValueOnce(new RpcError("disconnected"))
  await expect(live(disconnected, saved, vi.fn())).rejects.toThrow(/^disconnected$/)
  const failed = source()
  failed.request.mockRejectedValueOnce(new Error("private"))
  await expect(live(failed, saved, vi.fn())).rejects.toThrow(/^io$/)
  const stale = source()
  stale.request.mockRejectedValueOnce(new RpcError("timeout"))
  await expect(
    live(stale, saved, () => {
      if (stale.request.mock.calls.length) throw new DesktopError("stale")
    }),
  ).rejects.toThrow(/^stale$/)
})

test("R07-AC1 문맥은 빈 세션에서도 통계와 독립적이며 미제공과 0을 구분한다", async () => {
  const empty = { tokens: 3042, contextWindow: 64000, percent: 4.753125 }
  const before = { ...state, thinkingLevel: undefined, messageCount: 0, contextUsage: empty }
  const totals = {
    ...stats,
    totalMessages: 0,
    tokens: { input: 0, output: 0 },
    contextUsage: empty,
  }
  await expect(
    live(source(before, totals, { subagents: [] }), saved, vi.fn()),
  ).resolves.toMatchObject({
    input: 0,
    output: 0,
    thinking: null,
    agents: 0,
    context: { tokens: 3042, window: 64000 },
  })
  for (const context of [null, undefined, { tokens: 3042, contextWindow: 0, percent: 0 }]) {
    const rpc = source(
      {
        ...state,
        thinkingLevel: "high",
        model: { provider: "bench", id: "beta" },
        contextUsage: context,
      },
      { ...stats, tokens: { input: null, output: 17 }, contextUsage: context },
      {},
    )
    await expect(live(rpc, saved, vi.fn())).resolves.toStrictEqual({
      provider: "bench",
      model: "beta",
      thinking: "high",
      input: null,
      output: 17,
      context: null,
      agents: null,
    })
  }
})

test("R07-AC1 문맥·창·비율이 충돌하면 오래된 문맥을 섞지 않는다", async () => {
  const changed = { tokens: 32000, contextWindow: 64000, percent: 50 }
  for (const rpc of [
    source(state, { ...stats, contextUsage: changed }),
    source(state, stats, children, { ...state, contextUsage: changed }),
    source({ ...state, model: { ...state.model, contextWindow: 96000 } }),
    ...[{ percent: 0 }, { tokens: -1 }, { contextWindow: 0.5 }].map((patch) => {
      const context = { ...contextUsage, ...patch }
      return source({ ...state, contextUsage: context }, { ...stats, contextUsage: context })
    }),
  ])
    await expect(live(rpc, saved, vi.fn())).rejects.toMatchObject({ code: "conflict" })
})

test("R07-AC1 누락된 통계와 누락 호출이 있는 부분합은 확정값으로 표시하지 않는다", async () => {
  for (const patch of [
    { tokens: null },
    { tokens: { cacheRead: 9, total: 9 } },
    { tokensMissingCalls: 1 },
    { assistantMessages: 1, tokens: { input: 0, output: 0, total: 0 } },
  ]) {
    const rpc = source(state, { ...stats, ...patch })
    await expect(live(rpc, saved, vi.fn())).resolves.toMatchObject({ input: null, output: null })
  }
})

test("R07-AC1 잘못된 식별자나 수치·중복된 자식 ID를 상태값으로 쓰지 않는다", async () => {
  for (const rpc of [
    source({ ...state, model: { ...state.model, provider: "token-private" } }),
    source({ ...state, model: { ...state.model, id: sessionFile } }),
    source({ ...state, thinkingLevel: "private" }),
    source(state, stats, { subagents: [{ id: "one" }, { id: "one" }] }),
    source(state, stats, { subagents: [null] }),
    ...[
      { input: -1 },
      { output: Number.MAX_SAFE_INTEGER + 1 },
      { total: 117 },
      { reasoning: 18 },
    ].map((patch) => source(state, { ...stats, tokens: { ...stats.tokens, ...patch } })),
  ])
    await expect(live(rpc, saved, vi.fn())).rejects.toThrow(/^conflict$/)
})
