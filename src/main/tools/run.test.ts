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
function setup(mode: "always-ask" | "yolo" = "always-ask") {
  const notify = vi.fn(async (_frame: Frame) => {})
  const hostResult = vi.fn(async (_id: string, _result: string, _failed: boolean) => {})
  const execute = vi.fn(async (_host: Host, _effect: Effect) => "complete")
  const fail = vi.fn()
  const notice = vi.fn()
  const review = vi.fn(
    async (_request: ToolRequest, _remember: boolean, _signal: AbortSignal) => {},
  )
  let stale = false
  const run = new ToolRun(
    mode,
    "implement",
    { notify, hostResult },
    {
      execute,
      reviewFile: review,
      notice,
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
    notice,
    hostResult,
    review,
    fail,
    expire() {
      stale = true
    },
  }
}

test("R07-AC3 질문을 알릴 때 해당 요청이 처리 가능하며 기록 실패 시 되돌린다", async () => {
  const { run, notice, notify } = setup()
  let pending = false
  let target = ""
  notice.mockImplementationOnce((_: string, id: string) => {
    target = id
    pending = run.pending(id)
    throw new DesktopError("io")
  })
  expect(() => run.event(first)).toThrow("io")
  expect(pending).toBe(true)
  expect(run.pending(target)).toBe(false)
  expect(run.view().requests).toEqual([])
  await expect(run.answer(target, null)).rejects.toThrow("stale")
  expect(notify).not.toHaveBeenCalled()
})

test("R05-AC3·4 먼저 대기한 두 질문에 역순으로 답해도 소유한 한 번의 답변만 보낸다", async () => {
  const { run, notify, expire, notice } = setup()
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
  expect(notice.mock.calls).toEqual([
    ["question", a.id],
    ["question", b.id],
  ])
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

const redacted = { ...change, args: { path: ".env", text: "private", before: null } }
const rejectedHost = { ...invoke, arguments: { before: null, text: "private", path: ".env" } }
const refuse = {
  type: "tool_execution_end",
  toolName: change.toolName,
  toolCallId: change.toolCallId,
  result: { content: [{ type: "text", text: "denied" }], details: {}, isError: true },
  isError: true,
}

test("R05-AC2 보호 대상의 허용은 묻지 않고 실제 오류는 남겨 다음 질문을 이어간다", () => {
  const { run, notify, execute, review, hostResult } = setup()
  run.event(redacted)
  run.event({
    ...permission,
    title: `Allow tool: desk_change\nArguments:\n${JSON.stringify(redacted.args, null, 2)}`,
  })
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    type: "extension_ui_response",
    id: "U",
    cancelled: true,
  })
  run.event(refuse)
  expect(run.view().requests).toEqual([])
  expect(run.view().calls).toMatchObject([
    { name: "desk_change", problem: "denied", status: "failed" },
  ])
  expect(JSON.stringify(run.view())).not.toMatch(/\.env|private/)
  run.event(first)
  expect(run.waiting).toBe("question")
  expect(execute).not.toHaveBeenCalled()
  expect(review).not.toHaveBeenCalled()
  expect(hostResult).not.toHaveBeenCalled()
})

test.each(["SH", "HS", "취소", "철회"])(
  "R05-AC4 차단한 호스트는 실행하지 않고 유효한 요청에만 실패 한 번을 보낸다: %s",
  async (order) => {
    const { run, execute, hostResult, review } = setup("yolo")
    for (const frame of order === "HS" ? [rejectedHost, redacted] : [redacted, rejectedHost])
      run.event(frame)
    if (order === "취소") run.event({ type: "host_tool_cancel", id: "cancel", targetId: "H" })
    if (order === "철회") run.revoke()
    await run.drain()
    if (order === "취소" || order === "철회") expect(hostResult).not.toHaveBeenCalled()
    else
      expect(hostResult).toHaveBeenCalledExactlyOnceWith("H", "Action not confirmed: denied", true)
    expect(execute).not.toHaveBeenCalled()
    expect(review).not.toHaveBeenCalled()
    expect(JSON.stringify(run.view())).not.toMatch(/\.env|private/)
    if (order !== "철회") {
      run.event(refuse)
      expect(run.view().calls[0]?.status).toBe("failed")
      expect(() => run.event(rejectedHost)).toThrow()
    }
  },
)

test("R05-AC2 차단 요청에도 성공·중복·바뀐 인자·승인 없는 실행은 인정하지 않는다", () => {
  const { run } = setup("yolo")
  run.event(redacted)
  expect(() =>
    run.event({ ...refuse, isError: false, result: { ...refuse.result, isError: undefined } }),
  ).toThrow(DesktopError)
  for (const extra of [
    invoke,
    { ...rejectedHost, arguments: { ...rejectedHost.arguments, text: "private!" } },
    { ...rejectedHost, toolName: "desk_read", arguments: { path: ".env" } },
  ]) {
    const { run } = setup("yolo")
    run.event(redacted)
    expect(() => run.event(extra)).toThrow(DesktopError)
  }
  const duplicate = setup("yolo").run
  duplicate.event(rejectedHost)
  expect(() => duplicate.event({ ...rejectedHost, id: "H2" })).toThrow(DesktopError)
  const asking = setup().run
  asking.event(redacted)
  expect(() => asking.event(rejectedHost)).toThrow(DesktopError)
})

test("R05-AC4 생략한 부분만 다른 보호 요청과 일반 요청의 승인 제목을 추정하지 않는다", () => {
  const { run, notify } = setup()
  const prefix = "a".repeat(2200)
  const safe = { ...change.args, text: `${prefix} label=1234` }
  const unsafe = { ...change.args, text: `${prefix} token=1234` }
  run.event({ ...change, args: safe })
  run.event({ ...change, toolCallId: "other", args: unsafe })
  const full = JSON.stringify(safe, null, 2)
  run.event({
    ...permission,
    title: `Allow tool: desk_change\nArguments:\n${full.slice(0, 2000)}[…${full.length - 2000}ch elided…]`,
  })
  expect(run.view().requests).toEqual([])
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    type: "extension_ui_response",
    id: "U",
    cancelled: true,
  })
})

test.each(["allow", "deny", "withdraw", "close"])(
  "R05-AC2 OMP에서 허용해도 파일 권한과 취소 결과는 별개다: %s",
  async (action) => {
    const { run, notify, execute, hostResult, notice } = setup()
    const pendingAtAlert: boolean[] = []
    notice.mockImplementation((_: string, id: string) => pendingAtAlert.push(run.pending(id)))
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
    expect(pendingAtAlert).toEqual([true, true])
    expect(notice.mock.calls).toEqual([
      ["approval", prompt.id],
      ["approval", review.id],
    ])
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
