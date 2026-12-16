import { expect, test, vi } from "vitest"
import type { TodoPhases } from "../../shared/todo"
import { DesktopError } from "../ipc"
import { RpcError } from "../omp/rpc"
import { ask } from "./ask.fixture"
import { Registry } from "./registry"
import { implementation } from "./switch"

const before: TodoPhases = [{ name: "이전", tasks: [{ content: "초안", status: "completed" }] }]
const after: TodoPhases = [{ name: "승인", tasks: [{ content: "요약", status: "pending" }] }]

async function session() {
  const state = { dumpTools: [] as unknown[], todoPhases: before }
  const effects: unknown[] = []
  const reply = vi.fn((_type: string, data: unknown) => data)
  const request = vi.fn(
    async (type: string, fields?: Record<string, unknown>): Promise<unknown> => {
      if (type === "get_state") return reply(type, state)
      if (type === "set_todos") {
        state.todoPhases = fields?.phases as TodoPhases
        effects.push(state.todoPhases)
        return reply(type, { todoPhases: state.todoPhases })
      }
      if (type === "set_host_tools") {
        const tools = fields?.tools as { name: string; loadMode: string }[]
        state.dumpTools = [ask, ...tools.map(({ loadMode, ...tool }) => tool)]
        const toolNames = tools.map((tool) => tool.name)
        effects.push(toolNames)
        return reply(type, { toolNames })
      }
      throw new Error(type)
    },
  )
  await new Registry({ request }).select("plan", vi.fn())
  request.mockClear()
  effects.length = 0
  return { request, state, effects, reply }
}

const plan = ["desk_read", "desk_plan", "desk_todo"]
const implement = ["desk_read", "desk_change", "desk_todo"]

test("R05-AC5·6 승인한 목록으로 구현 전환 후 전송 실패 시 원래 계획과 목록으로 복구한다", async () => {
  const rpc = await session()
  const old = structuredClone(before)
  const next = structuredClone(after)
  const operation = implementation(rpc, old, next, vi.fn())
  old.length = 0
  next.length = 0
  const rollback = await operation
  expect(rpc.effects).toEqual([after, implement])
  await rollback()
  expect(rpc.effects).toEqual([after, implement, plan, before])
  expect(rpc.state.todoPhases).toEqual(before)
})

test.each([
  ["set_todos", "conflict"],
  ["set_host_tools", "unsupported"],
  ["get_state", "unsupported"],
  ["timeout", "timeout"],
] as const)(
  "R05-AC5·6 실제 적용 후 %s 응답 오류는 재시도 없이 복구하고 원인을 남긴다",
  async (fault, code) => {
    const rpc = await session()
    rpc.reply.mockImplementation((type, data) => {
      if (type === "set_todos" && fault === type && rpc.effects.length === 1)
        return { todoPhases: before }
      if (rpc.effects.length === 2 && fault !== "set_todos") {
        if (type === fault) return {}
        if (fault === "timeout") throw new RpcError("timeout")
      }
      return data
    })
    await expect(implementation(rpc, before, after, vi.fn())).rejects.toThrow(
      new DesktopError(code),
    )
    expect(rpc.effects).toEqual(
      fault === "set_todos" ? [after, before] : [after, implement, plan, before],
    )
    expect(rpc.state.todoPhases).toEqual(before)
  },
)

test("R05-AC5·6 계획과 목록을 대조한 뒤 다른 작업이 먼저 같은 목록을 썼다면 복구하지 않는다", async () => {
  const rpc = await session()
  rpc.reply.mockImplementation((type, data) => {
    if (type === "get_state" && rpc.request.mock.calls.length === 3) rpc.state.todoPhases = after
    return data
  })
  await expect(implementation(rpc, before, after, vi.fn())).rejects.toThrow(
    new DesktopError("conflict"),
  )
  expect(rpc.effects).toEqual([])
  expect(rpc.state.todoPhases).toEqual(after)
})

test.each(["original", "foreign"] as const)(
  "R05-AC5·6 구현 전환 도중 바뀐 목록(%s)은 덮지 않는다",
  async (owner) => {
    const rpc = await session()
    const changed = owner === "original" ? before : []
    rpc.reply.mockImplementation((type, data) => {
      if (type === "set_host_tools" && rpc.effects.length === 2) rpc.state.todoPhases = changed
      return data
    })
    await expect(implementation(rpc, before, after, vi.fn())).rejects.toThrow(
      new DesktopError(owner === "original" ? "conflict" : "disconnected"),
    )
    expect(rpc.effects).toEqual([after, implement, plan])
    expect(rpc.state.todoPhases).toEqual(changed)
  },
)

test("R05-AC5·6 복구 중 다른 목록을 관측하면 이후 같은 값으로 바뀌어도 소유권을 추정하지 않는다", async () => {
  const rpc = await session()
  const rollback = await implementation(rpc, before, after, vi.fn())
  let reads = 0
  rpc.reply.mockImplementation((type, data) => {
    if (type === "get_state" && ++reads === 2) return { ...rpc.state, todoPhases: [] }
    return data
  })
  await expect(rollback()).rejects.toThrow(new DesktopError("disconnected"))
  expect(rpc.effects).toEqual([after, implement, plan])
})

test("R05-AC5·6 세대 확인이 한 번이라도 실패하면 복구를 포함해 더 이상 요청하지 않는다", async () => {
  const sample = await session()
  await implementation(sample, before, after, vi.fn())
  for (let at = 0; at <= sample.request.mock.calls.length; at++) {
    const rpc = await session()
    let expired = false
    const check = () => {
      if (!expired && rpc.request.mock.calls.length === at) {
        expired = true
        throw new DesktopError("stale")
      }
    }
    const sent = sample.request.mock.calls.slice(0, at)
    const written = sent.some(([type]) => type === "set_todos")
    await expect(implementation(rpc, before, after, check)).rejects.toThrow(
      new DesktopError(written ? "disconnected" : "stale"),
    )
    expect(rpc.request.mock.calls).toEqual(sent)
  }
})

test.each(["plan", "todo", "state", "stale", "ok"] as const)(
  "R05-AC5·6 복구(%s)는 한 번만 허용하고 원상태를 입증하지 못하면 연결 해제를 요구한다",
  async (fault) => {
    const rpc = await session()
    let active = true
    const rollback = await implementation(rpc, before, after, () => {
      if (!active) throw new DesktopError("stale")
    })
    rpc.reply.mockImplementation((type, data) => {
      if (fault === "plan" && type === "set_host_tools") return {}
      if (type === "set_todos") {
        if (fault === "todo") return { todoPhases: after }
        if (fault === "state") rpc.state.dumpTools = []
      }
      return data
    })
    if (fault === "stale") active = false
    const restoring = rollback()
    const duplicate = rollback()
    await Promise.all([
      fault === "ok"
        ? expect(restoring).resolves.toBeUndefined()
        : expect(restoring).rejects.toThrow(new DesktopError("disconnected")),
      expect(duplicate).rejects.toThrow(new DesktopError("stale")),
    ])
    const count = rpc.request.mock.calls.length
    await expect(rollback()).rejects.toThrow(new DesktopError("stale"))
    expect(rpc.request).toHaveBeenCalledTimes(count)
    expect(rpc.effects).toEqual(
      fault === "stale"
        ? [after, implement]
        : fault === "plan"
          ? [after, implement, plan]
          : [after, implement, plan, before],
    )
  },
)
