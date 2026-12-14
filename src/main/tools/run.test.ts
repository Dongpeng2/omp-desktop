import { expect, test, vi } from "vitest"
import type { ToolRequest } from "../../shared/tools"
import { DesktopError } from "../ipc"
import type { Frame } from "../omp/rpc"
import type { Host } from "./grants"
import { type Effect, ToolRun } from "./run"

const first = {
  type: "extension_ui_request",
  method: "form",
  id: "F1",
  html: '<form><label>제목<input name="title" required></label></form>',
}
const second = {
  ...first,
  id: "F2",
  html: '<form><label>분류<input name="tag" required></label></form>',
}
function setup() {
  const notify = vi.fn(async (_frame: Frame) => {})
  const hostResult = vi.fn(async (_id: string, _result: string, _failed: boolean) => {})
  const execute = vi.fn(async (_host: Host, _effect: Effect) => "complete")
  const fail = vi.fn()
  const review = vi.fn(
    async (_request: ToolRequest, _remember: boolean, _signal: AbortSignal) => {},
  )
  let stale = false
  const run = new ToolRun(
    "always-ask",
    "implement",
    { notify, hostResult },
    {
      execute,
      reviewFile: review,
      update: () => {},
      fail,
      check() {
        if (stale) throw new Error("stale")
      },
    },
  )
  return {
    run,
    notify,
    execute,
    hostResult,
    review,
    fail,
    expire() {
      stale = true
    },
  }
}

test("R05-AC3·4 먼저 대기한 두 질문에 역순으로 답해도 소유한 한 번의 답변만 보낸다", async () => {
  const { run, notify, expire } = setup()
  run.event(first)
  run.event(second)
  expect(run.waiting).toBe("question")
  const [a, b] = run.view().requests
  if (!a || !b) throw Error("missing")
  expect(a.id).not.toEqual(first.id)
  expect(JSON.stringify(a)).not.toContain("<form>")
  await run.answer(b.id, { tag: "설계" })
  expect(notify).toHaveBeenCalledWith({
    type: "extension_ui_response",
    id: "F2",
    data: { tag: "설계" },
  })
  await expect(run.answer(b.id, null)).rejects.toThrow("stale")
  expire()
  await expect(run.answer(a.id, { title: "실행" })).rejects.toThrow("stale")
  expect(notify).toHaveBeenCalledTimes(1)
  run.revoke()
  await run.drain()
  expect(run.view().requests).toEqual([])
})

test("R05-AC4 표시할 수 없는 폼과 철회한 요청은 답을 만들지 않는다", async () => {
  const { run, notify } = setup()
  run.event({ ...first, html: '<form><input type=password name="secret"></form>' })
  expect(notify).toHaveBeenCalledWith({ type: "extension_ui_response", id: "F1", cancelled: true })
  expect(run.view().problem).toBeTruthy()
  run.event(second)
  const ticket = run.view().requests[0]
  if (!ticket) throw Error("missing question")
  run.event({ type: "extension_ui_request", method: "cancel", id: "N", targetId: "F2" })
  expect(run.view().requests).toEqual([])
  await expect(run.answer(ticket.id, null)).rejects.toThrow("stale")
  expect(notify).toHaveBeenCalledTimes(1)
})

const change = {
  type: "tool_execution_start",
  toolCallId: "C",
  toolName: "desk_change",
  args: { path: "a.txt", before: null, text: "new" },
}
const permission = {
  type: "extension_ui_request",
  id: "U",
  method: "select",
  approval: true,
  title: `Allow tool: desk_change\nArguments:\n${JSON.stringify(change.args, null, 2)}`,
  options: ["Approve", "Approve desk_change for this session", "Deny"],
}
const invoke = {
  type: "host_tool_call",
  id: "H",
  toolCallId: "C",
  toolName: "desk_change",
  arguments: change.args,
}

test.each(["allow", "deny", "withdraw", "close"])(
  "R05-AC2 OMP에서 허용해도 파일 권한과 취소 결과는 별개다: %s",
  async (action) => {
    const { run, notify, execute, hostResult } = setup()
    const shown = Promise.withResolvers<void>()
    let writes = 0
    execute.mockImplementation(async (_, effect) => {
      const consent = effect.confirm({ kind: "write", path: "a.txt", before: null, after: "new" })
      shown.resolve()
      await consent
      effect.check()
      writes++
      effect.call.applied = { path: "a.txt", before: null, after: "a".repeat(64) }
      return "created"
    })
    run.event(change)
    run.event(permission)
    const prompt = run.view().requests[0]
    if (!prompt) throw Error("missing approval")
    expect(run.waiting).toBe("approval")
    await run.answer(prompt.id, "Approve")
    expect(notify).toHaveBeenCalledWith({
      type: "extension_ui_response",
      id: "U",
      value: "Approve",
    })
    expect(execute).not.toHaveBeenCalled()
    run.event(invoke)
    await shown.promise
    const review = run.view().requests[0]
    if (review?.kind !== "write") throw Error("missing file consent")
    expect(run.waiting).toBe("approval")
    expect(writes).toBe(0)
    if (action === "withdraw") run.event({ type: "host_tool_cancel", id: "cancel", targetId: "H" })
    else if (action === "close") run.revoke()
    else await run.answer(review.id, action === "allow" ? "Approve" : null)
    await run.drain()
    expect(writes).toBe(action === "allow" ? 1 : 0)
    if (action === "allow") expect(hostResult).toHaveBeenCalledWith("H", "created", false)
    else if (action === "deny")
      expect(hostResult).toHaveBeenCalledWith("H", expect.any(String), true)
    else expect(hostResult).not.toHaveBeenCalled()
    expect(run.view().requests).toEqual([])
    await expect(run.answer(review.id, "Approve")).rejects.toThrow("stale")
    expect(run.waiting).toBeUndefined()
  },
)

test.each(["withdraw", "decline", "allow"])(
  "R05-AC2 렌더러의 긍정 응답만으로 쓰지 않으며 별도 확인 중 취소를 따른다: %s",
  async (choice) => {
    const { run, execute, review, hostResult } = setup()
    const approval = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<void>()
    review.mockReturnValueOnce(approval.promise)
    let applied = false
    execute.mockImplementation(async (_, effect) => {
      const result = effect.confirm({ kind: "write", path: "a.txt", before: null, after: "new" })
      pending.resolve()
      await result
      effect.check()
      applied = true
      return "success"
    })
    run.event(change)
    run.event(permission)
    const access = run.view().requests[0]
    if (!access) throw Error("missing permission")
    await run.answer(access.id, "Approve")
    run.event(invoke)
    await pending.promise
    const ticket = run.view().requests[0]
    if (!ticket) throw Error("missing file")
    const answering = run.answer(ticket.id, "Approve")
    const signal = review.mock.calls[0]?.[2]
    expect(signal?.aborted).toBe(false)
    await expect(run.answer(ticket.id, "Approve")).rejects.toThrow("busy")
    expect(applied).toBe(false)
    if (choice === "withdraw") {
      run.event({ type: "host_tool_cancel", id: "gone", targetId: "H" })
      expect(signal?.aborted).toBe(true)
    }
    if (choice === "decline") approval.reject(new DesktopError("cancelled"))
    else approval.resolve()
    if (choice === "withdraw") await expect(answering).rejects.toThrow("stale")
    else await answering
    await run.drain()
    expect(applied).toBe(choice === "allow")
    if (choice === "withdraw") expect(hostResult).not.toHaveBeenCalled()
    if (choice === "decline") expect(hostResult).toHaveBeenCalledWith("H", expect.any(String), true)
  },
)
