import { assert, expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { Refused } from "./grants"
import { Interactions } from "./interactions"

const form = {
  type: "extension_ui_request",
  id: "F",
  method: "form",
  html: '<form><label>제목<input name="title" required></label></form>',
}
const ask = {
  type: "tool_execution_start",
  toolCallId: "A",
  toolName: "ask",
  args: { html: form.html },
}
const stale = new DesktopError("stale")
const cancel = { type: "extension_ui_request", method: "cancel", id: "N", targetId: "U" }
const cancelHost = { type: "host_tool_cancel", id: "N2", targetId: "H" }
const change = {
  toolCallId: "C",
  toolName: "desk_change",
  args: { text: "새 글", path: "가.txt", before: null },
}
const start = { type: "tool_execution_start", ...change }
const end = {
  type: "tool_execution_end",
  toolCallId: "C",
  toolName: "desk_change",
  result: {},
  isError: false,
}
const select = {
  type: "extension_ui_request",
  id: "U",
  method: "select",
  title:
    'Allow tool: desk_change\nArguments:\n{\n  "text": "새 글",\n  "path": "가.txt",\n  "before": null\n}',
  options: ["Approve", "Approve desk_change for this session", "Deny"],
  approval: true,
}
const host = {
  type: "host_tool_call",
  id: "H",
  toolCallId: "C",
  toolName: "desk_change",
  arguments: change.args,
}

test("R05-AC3 시작 전에도 원문 대신 질문을 표시하고 원래 실행에서만 한 번 제출한다", () => {
  const run = new Interactions("always-ask", "implement")
  const other = new Interactions("always-ask", "implement")
  expect(run.receive(form)).toBeUndefined()
  const [question] = run.pending
  expect(question).toMatchObject({
    kind: "question",
    id: "F",
    question: { items: [{ label: "제목", name: "title", required: true }] },
  })
  expect(JSON.stringify(question)).not.toContain("<form>")
  if (question?.kind === "question") question.question.items.length = 0
  expect(run.pending).not.toEqual([question])
  expect(() => other.answer("F", null)).toThrow(stale)
  expect(() => run.answer("F", {})).toThrow(new DesktopError("invalid"))
  expect(run.answer("F", { title: "한글" })).toStrictEqual({
    type: "extension_ui_response",
    id: "F",
    data: { title: "한글" },
  })
  expect(run.pending).toEqual([])
  expect(() => run.answer("F", null)).toThrow(stale)
  other.receive(form)
  expect(other.answer("F", null)).toStrictEqual({
    type: "extension_ui_response",
    id: "F",
    cancelled: true,
  })
})

test("R05-AC2 실제 선택지는 보존하되 일회 승인만 해당 호출과 전체 인자에 묶는다", () => {
  const run = new Interactions("always-ask", "implement")
  run.receive(start)
  run.receive(form)
  const request = structuredClone(select)
  run.receive(request)
  request.options.length = 0
  const permission = run.pending[1]
  assert(permission?.kind === "permission")
  expect(permission).toStrictEqual({
    kind: "permission",
    id: "U",
    call: change,
    options: select.options,
  })
  permission.call.args.path = "다른.txt"
  permission.options.pop()
  for (const value of [select.options[1], "approve", { value: "Approve" }, true])
    expect(() => run.answer("U", value)).toThrow(new DesktopError("invalid"))
  expect(run.pending[1]).toMatchObject({ call: change, options: select.options })
  expect(run.answer("U", "Approve")).toStrictEqual({
    type: "extension_ui_response",
    id: "U",
    value: "Approve",
  })
  expect(() => run.answer("U", "Approve")).toThrow(stale)
  expect(run.pending).toMatchObject([{ id: "F" }])
  const command = run.receive(host)
  assert(command)
  expect(command.input).toStrictEqual({ toolName: "desk_change", args: change.args })
  run.check(command)
  expect(() => run.check({ ...command })).toThrow(stale)
  expect(() => run.receive({ ...host, id: "H2", toolCallId: "C2" })).toThrow(
    new DesktopError("denied"),
  )
})

test.each(["Deny", null])("R05-AC2 %s 응답은 명시적 거절이며 yolo도 우회하지 않는다", (value) => {
  const run = new Interactions("yolo", "implement")
  run.receive(start)
  run.receive(select)
  expect(run.answer("U", value)).toStrictEqual({
    type: "extension_ui_response",
    id: "U",
    value: "Deny",
  })
  expect(() => run.receive(host)).toThrow(new DesktopError("denied"))
})

test("R05-AC4 yolo의 시작과 호스트는 두 순서 모두 둘째 프레임에서만 열린다", () => {
  for (const [first, second] of [
    [host, start],
    [start, host],
  ] as const) {
    const run = new Interactions("yolo", "implement")
    expect(run.receive(first)).toBeUndefined()
    const command = run.receive(second)
    assert(command)
    expect(command).toMatchObject({ id: "H", toolCallId: "C", input: { args: change.args } })
    run.check(command)
  }
})

test("R05-AC2 시작과 선행 호스트 모두 민감 경로·내용을 승인 전에 차단한다", () => {
  for (const [toolName, args] of [
    ["desk_read", { path: ".env" }],
    ["desk_change", { ...change.args, text: "password=합성" }],
    ["desk_change", { path: ".env", text: null, before: "0".repeat(64) }],
  ] as const) {
    const run = new Interactions("yolo", "implement")
    expect(() => run.receive({ ...start, toolName, args })).toThrow(new Refused("C"))
    expect(() => run.receive({ ...host, toolName, arguments: args })).toThrow(new Refused("C", "H"))
    expect(() =>
      run.receive({
        ...select,
        title: `Allow tool: ${toolName}\nArguments:\n${JSON.stringify(args, null, 2)}`,
        options: ["Approve", `Approve ${toolName} for this session`, "Deny"],
      }),
    ).toThrow(new DesktopError("denied"))
    expect(run.pending).toEqual([])
  }
})

test("R05-AC4 시작·호스트의 잘못된 호출 ID와 숨은 키, 모드 밖 인자는 보류하지 않는다", () => {
  const plan = { toolName: "desk_plan", args: { goal: "정리", steps: ["읽기"] } }
  const todo = { toolName: "desk_todo", args: { phases: [{ name: "제목", tasks: [], extra: 1 }] } }
  for (const frame of [
    { ...start, toolCallId: " " },
    { ...host, toolCallId: "C\n" },
    { ...start, approved: true },
    { ...start, args: { ...change.args, extra: 1 } },
    { ...start, ...todo },
    { ...host, toolName: plan.toolName, arguments: { ...plan.args, extra: 1 } },
    { ...start, toolName: "unknown" },
    { ...start, ...plan },
    { ...host, toolName: plan.toolName, arguments: plan.args },
  ]) {
    const run = new Interactions("yolo", "implement")
    expect(() => run.receive(frame)).toThrow(DesktopError)
    expect(run.pending).toEqual([])
  }
  const run = new Interactions("yolo", "plan")
  run.receive({ ...start, ...plan })
  expect(run.receive({ ...host, toolName: plan.toolName, arguments: plan.args })?.input).toEqual(
    plan,
  )
})

test("R05-AC1 종료는 이름과 호출 ID가 일치하는 승인·호스트만 만료시킨다", () => {
  for (const approved of [true, false]) {
    const run = new Interactions("always-ask", "implement")
    run.receive(form)
    run.receive(start)
    run.receive(select)
    expect(() => run.receive({ ...end, toolName: "desk_read" })).toThrow(DesktopError)
    expect(() => run.receive({ ...end, toolCallId: "U" })).toThrow(DesktopError)
    if (approved) run.answer("U", "Approve")
    const command = approved && run.receive(host)
    run.receive(end)
    expect(run.pending).toMatchObject([{ id: "F" }])
    expect(() => run.answer("U", "Approve")).toThrow(stale)
    if (approved) {
      assert(command)
      expect(() => run.check(command)).toThrow(stale)
    }
    expect(() => run.receive(start)).toThrow(stale)
    expect(() => run.receive(end)).toThrow(stale)
  }
})

test("R05-AC3 질문 전후 시작이 엇갈려도 같은 폼을 요청한 도구 종료만 반영한다", () => {
  const run = new Interactions("always-ask", "implement")
  const second = { ...form, id: "F2", html: '<form><input name="second"></form>' }
  run.receive(form)
  run.receive({ ...ask, toolCallId: "A2", args: { html: second.html } })
  run.receive(ask)
  run.receive(second)
  run.receive({ ...end, toolCallId: "A2", toolName: "ask" })
  expect(run.pending).toMatchObject([{ id: "F" }])
  expect(() => run.answer("F2", null)).toThrow(stale)
  run.answer("F", { title: "제출" })
  run.receive({ ...end, toolCallId: "A", toolName: "ask" })
  expect(() => run.receive(ask)).toThrow(stale)
  expect(() => run.receive({ ...start, toolCallId: "A" })).toThrow(stale)
  expect(() => run.receive({ ...host, toolCallId: "A" })).toThrow(stale)
})

test("R05-AC4 ask와 호스트 사이에 호출 ID를 재사용하거나 모호한 질문을 연결하지 않는다", () => {
  for (const [first, next] of [
    [ask, ask],
    [ask, { ...start, toolCallId: "A" }],
    [ask, { ...host, toolCallId: "A" }],
    [start, { ...ask, toolCallId: "C" }],
    [host, { ...ask, toolCallId: "C" }],
  ] as const) {
    const run = new Interactions("yolo", "implement")
    run.receive(first)
    expect(() => run.receive(next)).toThrow(stale)
  }
  const run = new Interactions("always-ask", "implement")
  expect(() => run.receive({ ...ask, args: { html: form.html, extra: true } })).toThrow(
    DesktopError,
  )
  run.receive(ask)
  run.receive(form)
  expect(() => run.receive({ ...ask, toolCallId: "A2" })).toThrow(DesktopError)
  expect(() => run.answer("F", null)).toThrow(stale)
})

test("R05-AC4 취소 프레임은 targetId만 철회하며 응답이나 새 ID 재사용을 허용하지 않는다", () => {
  const run = new Interactions("write", "implement")
  run.receive(form)
  run.receive(start)
  run.receive(select)
  expect(() => run.receive({ ...cancelHost, targetId: "U" })).toThrow(DesktopError)
  expect(() => run.receive({ ...cancel, id: "M", extra: true })).toThrow(DesktopError)
  expect(run.pending).toMatchObject([{ id: "F" }, { id: "U" }])
  expect(run.receive(cancel)).toBeUndefined()
  expect(run.receive({ ...cancel, id: "N3" })).toBeUndefined()
  expect(run.pending).toMatchObject([{ id: "F" }])
  expect(() => run.answer("U", "Approve")).toThrow(stale)
  expect(() => run.answer("N", null)).toThrow(stale)
  expect(() => run.receive({ ...form, id: "N" })).toThrow(stale)
  expect(run.receive({ ...cancel, id: "N4", targetId: "F" })).toBeUndefined()
  expect(run.pending).toEqual([])
  expect(() => run.answer("F", { title: "늦은 답" })).toThrow(stale)
})

test("R05-AC4 시작 전이나 승인 후 호스트를 철회하면 늦은 실행과 완료 전달을 차단한다", () => {
  const early = new Interactions("yolo", "implement")
  early.receive(host)
  expect(early.receive(cancelHost)).toBeUndefined()
  expect(() => early.receive(start)).toThrow(stale)
  early.receive(end)

  for (const target of [cancel, cancelHost]) {
    const run = new Interactions("always-ask", "implement")
    run.receive(start)
    run.receive(select)
    run.answer("U", "Approve")
    const command = run.receive(host)
    assert(command)
    expect(run.receive(target)).toBeUndefined()
    expect(() => run.check(command)).toThrow(stale)
    run.receive(end)
  }
})

test("R05-AC4 중복 ID는 형식 검사 전에 만료하고 이전 질문·승인·호스트도 열지 않는다", () => {
  const run = new Interactions("always-ask", "implement")
  run.receive(form)
  run.receive(start)
  run.receive(select)
  expect(() => run.receive({ ...host, id: "F" })).toThrow(stale)
  expect(() => run.receive({ ...form, id: "U", timeout: 1 })).toThrow(stale)
  expect(run.pending).toEqual([])
  expect(() => run.answer("F", null)).toThrow(stale)
  expect(() => run.answer("U", "Approve")).toThrow(stale)

  const other = new Interactions("yolo", "implement")
  other.receive(start)
  const command = other.receive(host)
  assert(command)
  expect(() => other.receive({ ...cancel, id: "H" })).toThrow(stale)
  expect(() => other.check(command)).toThrow(stale)
  expect(() => other.receive({ ...form, timeout: 1 })).toThrow(new DesktopError("unsupported"))
  expect(() => other.receive({ ...select, id: "F" })).toThrow(stale)
  expect(() => other.receive({ ...host, id: "H2", arguments: {} })).toThrow(
    new DesktopError("invalid"),
  )
  expect(() => other.receive({ ...form, id: "H2" })).toThrow(stale)
})

test("R05-AC3 시작 전에 답하거나 철회된 폼과 같은 내용도 새 요청 ID로 바로 표시한다", () => {
  const run = new Interactions("always-ask", "implement")
  run.receive(form)
  run.answer("F", { title: "첫 답" })
  run.receive({ ...form, id: "F2" })
  run.receive({ ...cancel, targetId: "F2" })
  run.receive({ ...form, id: "F3" })
  expect(run.pending).toMatchObject([{ id: "F3" }])
  expect(() => run.answer("F2", null)).toThrow(stale)
  expect(run.answer("F3", { title: "새 답" })).toMatchObject({ id: "F3", data: { title: "새 답" } })
})

test("R05-AC4 실행 종료 후 대기 중인 입력과 이미 승인된 호스트, 새 호출을 모두 차단한다", () => {
  const run = new Interactions("yolo", "implement")
  run.receive(start)
  const command = run.receive(host)
  assert(command)
  run.receive(form)
  run.receive({ ...start, toolCallId: "C2" })
  run.receive(select)
  run.close()
  run.close()
  expect(run.pending).toEqual([])
  expect(() => run.answer("F", null)).toThrow(stale)
  expect(() => run.answer("U", "Approve")).toThrow(stale)
  expect(() => run.check(command)).toThrow(stale)
  expect(() => run.receive(ask)).toThrow(stale)
  expect(() => run.receive({ ...form, id: "new" })).toThrow(stale)
})

test("R05-AC4 실행마다 소모한 요청과 종료된 호출까지 포함해 256건으로 제한한다", () => {
  const questions = new Interactions("always-ask", "implement")
  const calls = new Interactions("always-ask", "implement")
  for (let i = 0; i < 256; i++) {
    const id = String(i)
    questions.receive({ ...form, id, html: `<form><input name="q${id}"></form>` })
    questions.answer(id, null)
    calls.receive({ ...start, toolCallId: id })
    calls.receive({ ...end, toolCallId: id })
  }
  expect(() => questions.receive(form)).toThrow(stale)
  expect(() => questions.receive({ ...form, id: "1" })).toThrow(stale)
  expect(() => calls.receive(ask)).toThrow(stale)
  expect(() => calls.receive(start)).toThrow(stale)
})
