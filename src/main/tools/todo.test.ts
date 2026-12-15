import { expect, test, vi } from "vitest"
import { type TodoPhases, todoProgress } from "../../shared/todo"
import { DesktopError } from "../ipc"
import { RpcError } from "../omp/rpc"
import { Todos } from "./todo"

const pending: TodoPhases = [{ name: "준비", tasks: [{ content: "요약", status: "pending" }] }]

test("R05-AC6 추가·재개·포기 후 현재 목록에서만 진행률을 구한다", () => {
  type Task = TodoPhases[number]["tasks"][number]
  const first: Task = { content: "요약", status: "completed" }
  const answer: TodoPhases[number] = {
    name: "답변",
    tasks: [{ content: "본문", status: "in_progress" }],
  }
  const phases = [{ name: "준비", tasks: [first] }, answer]
  expect(todoProgress(phases)).toEqual({ completed: 1, total: 2, abandoned: 0 })
  const extra: Task = { content: "수정", status: "pending" }
  answer.tasks.push(extra)
  expect(todoProgress(phases)).toEqual({ completed: 1, total: 3, abandoned: 0 })
  first.status = "pending"
  extra.status = "abandoned"
  expect(todoProgress(phases)).toEqual({ completed: 0, total: 2, abandoned: 1 })
  expect(todoProgress([{ name: "제외", tasks: [extra] }])).toEqual({
    completed: 0,
    total: 0,
    abandoned: 1,
  })
  expect(todoProgress([])).toBeUndefined()
})

test("R05-AC6 실제 상태에서 Todo만 읽고 빈 목록까지 전체 교체한다", async () => {
  let state: unknown = pending
  const todos = new Todos({
    async request(type, fields) {
      if (type === "get_state") return { todoPhases: state, isSettled: true }
      if (type !== "set_todos") throw new Error("unexpected")
      state = fields?.phases
      return { todoPhases: state }
    },
  })
  expect(await todos.read()).toEqual(pending)
  expect(await todos.replace(pending, [], vi.fn())).toEqual([])
  expect(state).toEqual([])
})

const task = { content: "요약", status: "pending" }
const phase = { name: "준비", tasks: [task] }
const unsupported = [
  { ...phase, id: 1 },
  { ...phase, tasks: [{ ...task, details: "상세" }] },
  { ...phase, tasks: [{ ...task, notes: ["참고"] }] },
  { ...phase, tasks: [{ ...task, status: "not_a_status" }] },
  { ...phase, name: "준비\u202e" },
  { ...phase, tasks: [{ ...task, content: "   " }] },
  { ...phase, tasks: [{ ...task, content: "API_KEY=example" }] },
  { ...phase, tasks: [{ ...task, content: "a".repeat(8192) }] },
  { ...phase, tasks: Array(1024).fill(task) },
]

test("R05-AC6 손실되거나 표시할 수 없는 항목은 양방향 모두 차단한다", async () => {
  for (const invalid of unsupported) {
    const request = vi.fn().mockResolvedValue({ todoPhases: [invalid] })
    const todos = new Todos({ request })
    const input = [invalid] as TodoPhases
    await expect(todos.replace([], input, vi.fn())).rejects.toThrow(new DesktopError("invalid"))
    await expect(todos.replace(input, [], vi.fn())).rejects.toThrow(new DesktopError("invalid"))
    expect(request).not.toHaveBeenCalled()
    await expect(todos.replace([], [], vi.fn())).rejects.toThrow(new DesktopError("unsupported"))
    expect(request.mock.calls).toEqual([["get_state"]])
  }
})

test("R05-AC6 바뀐 목록은 건드리지 않으며 대기 중 수정도 허가한 내용으로 쓰지 않는다", async () => {
  const request = vi.fn().mockResolvedValue({ todoPhases: pending })
  const todos = new Todos({ request })
  const expected: TodoPhases = []
  const operation = todos.replace(expected, [], vi.fn())
  expected.push(...pending)
  await expect(operation).rejects.toThrow(new DesktopError("conflict"))
  expect(request.mock.calls).toEqual([["get_state"]])
})

const exchange = [["get_state"], ["set_todos", { phases: pending }], ["get_state"]]

test.each([
  { reply: [], after: pending, code: "conflict" },
  { reply: pending, after: [], code: "conflict" },
  {
    reply: [{ ...phase, tasks: [{ ...task, status: "unknown" }] }],
    after: pending,
    code: "unsupported",
  },
  { reply: pending, after: undefined, code: "unsupported" },
] as const)(
  "R05-AC6 교체 응답과 현재 목록이 모두 일치해야 확정한다 $code",
  async ({ reply, after, code }) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ todoPhases: [] })
      .mockResolvedValueOnce({ todoPhases: reply })
      .mockResolvedValueOnce({ todoPhases: after })
    const next = structuredClone(pending)
    const operation = new Todos({ request }).replace([], next, vi.fn())
    next.length = 0
    await expect(operation).rejects.toThrow(new DesktopError(code))
    expect(request.mock.calls).toEqual(exchange)
  },
)

test.each([0, 1, 2, 3])(
  "R05-AC6 %i번째 요청 후 세대 만료 시 후속 명령·결과를 차단한다",
  async (at) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ todoPhases: [] })
      .mockResolvedValue({ todoPhases: pending })
    const check = () => {
      if (request.mock.calls.length === at) throw new DesktopError("stale")
    }
    await expect(new Todos({ request }).replace([], pending, check)).rejects.toThrow(
      new DesktopError("stale"),
    )
    expect(request.mock.calls).toEqual(exchange.slice(0, at))
  },
)

test("R05-AC6 교체 실패 시 재조회하되 원문·재시도·자동 복구 없이 중단한다", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ todoPhases: [] })
    .mockRejectedValueOnce(new Error("비공개 정보"))
    .mockResolvedValueOnce({ todoPhases: pending })
    .mockRejectedValueOnce(new RpcError("timeout"))
  const todos = new Todos({ request })
  await expect(todos.replace([], pending, vi.fn())).rejects.toThrow(new DesktopError("io"))
  expect(request.mock.calls).toEqual(exchange)
  const read = todos.read()
  await expect(read).rejects.toBeInstanceOf(DesktopError)
  await expect(read).rejects.toThrow(new DesktopError("timeout"))
})

test("R05-AC6 조회 실패 시에도 세대가 만료되었다면 이전 작업 결과를 전달하지 않는다", async () => {
  const request = vi.fn().mockRejectedValue(new RpcError("busy"))
  const check = () => {
    if (request.mock.calls.length) throw new DesktopError("stale")
  }
  await expect(new Todos({ request }).replace([], pending, check)).rejects.toThrow(
    new DesktopError("stale"),
  )
  expect(request.mock.calls).toEqual([["get_state"]])
})
