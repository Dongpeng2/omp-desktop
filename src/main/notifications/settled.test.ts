import { expect, test, vi } from "vitest"
import { settled } from "./settled"

const idle = { sessionId: "session", isSettled: true, messageCount: 2 }
const empty = { subagents: [] }

function rpc(before: unknown, children: unknown, after: unknown) {
  const states = [before, after]
  return {
    request: vi.fn(async (command: string) => {
      if (command === "get_state") return states.shift()
      if (command === "get_subagents") return children
      throw new Error(command)
    }),
  }
}

test("R07-AC3 원본 대조가 진행되는 동안 다시 바빠지거나 연결이 바뀌면 완료를 확정하지 않는다", async () => {
  let closed = false
  const same = rpc(idle, empty, idle)
  const scan = vi.fn(async () => {
    expect(same.request.mock.calls).toEqual([["get_state"], ["get_subagents"]])
    closed = true
  })
  await expect(
    settled(
      same,
      "session",
      () => {
        if (closed) throw new Error("stale")
      },
      scan,
    ),
  ).rejects.toThrow("stale")
  expect(same.request).toHaveBeenCalledTimes(2)
  const changed = rpc(idle, empty, { ...idle, isSettled: false })
  const inspect = vi.fn(async () => {
    expect(changed.request.mock.calls).toHaveLength(2)
  })
  await expect(settled(changed, "session", vi.fn(), inspect)).resolves.toBe(false)
  expect(inspect).toHaveBeenCalledTimes(1)
  await expect(
    settled(rpc(idle, { subagents: [{ id: "active" }] }, idle), "session", vi.fn(), inspect),
  ).resolves.toBe(false)
  expect(inspect).toHaveBeenCalledTimes(1)
})

test("R07-AC3 자식이 없고 조회 전후 같은 세션의 유휴 상태와 메시지 수가 유지돼야 알린다", async () => {
  const source = rpc(idle, empty, idle)
  await expect(settled(source, "session", vi.fn())).resolves.toBe(true)
  expect(source.request.mock.calls).toEqual([["get_state"], ["get_subagents"], ["get_state"]])
  const changed = rpc(idle, empty, { ...idle, messageCount: 3 })
  await expect(settled(changed, "session", vi.fn())).resolves.toBe(false)
})

test.each([
  null,
  { ...idle, sessionId: "other" },
  { ...idle, isSettled: false },
  { ...idle, isSettled: "true" },
  { ...idle, messageCount: undefined },
  { ...idle, messageCount: -1 },
  { ...idle, messageCount: 2.5 },
  { ...idle, isStreaming: true },
  { ...idle, isCompacting: true },
  { ...idle, hasPendingAsyncWork: true },
  { ...idle, queuedMessageCount: 1 },
])("R07-AC3 앞뒤 어느 시점이든 유휴 근거가 잘못되면 알리지 않는다: %j", async (bad) => {
  await expect(settled(rpc(bad, empty, idle), "session", vi.fn())).resolves.toBe(false)
  await expect(settled(rpc(idle, empty, bad), "session", vi.fn())).resolves.toBe(false)
})

test.each([
  undefined,
  null,
  {},
  { subagents: null },
  { subagents: { length: 0 } },
  { subagents: [{ id: "child", status: "running" }] },
  { subagents: [{ id: "child", status: "completed" }] },
])("R07-AC3 빈 자식 목록이 명시되지 않으면 알리지 않는다: %j", async (children) => {
  await expect(settled(rpc(idle, children, idle), "session", vi.fn())).resolves.toBe(false)
})

test.each([0, 1, 2, 3])("R07-AC3 조회 %i회째 연결이 바뀌면 즉시 중단한다", async (at) => {
  const source = rpc(idle, empty, idle)
  const check = () => {
    if (source.request.mock.calls.length >= at) throw new Error("stale")
  }
  await expect(settled(source, "session", check)).rejects.toThrow("stale")
  expect(source.request).toHaveBeenCalledTimes(at)
})

test("R07-AC3 RPC 실패도 연결 세대를 다시 확인하고 전파한다", async () => {
  const failure = new Error("disconnected")
  const source = rpc(idle, empty, idle)
  source.request.mockRejectedValueOnce(failure)
  await expect(settled(source, "session", vi.fn())).rejects.toBe(failure)

  source.request.mockRejectedValueOnce(failure)
  const check = () => {
    if (source.request.mock.calls.length === 2) throw new Error("stale")
  }
  await expect(settled(source, "session", check)).rejects.toThrow("stale")
})
