import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { approval, type Started } from "./approval"

function select(name: string, body: string) {
  return {
    type: "extension_ui_request",
    id: "U1",
    method: "select",
    title: `Allow tool: ${name}\nArguments:\n${body}`,
    options: ["Approve", `Approve ${name} for this session`, "Deny"],
    approval: true,
  }
}

const read = { toolCallId: "C1", toolName: "desk_read", args: { path: "가.txt" } }
const request = select("desk_read", '{\n  "path": "가.txt"\n}')

function denied(frame: unknown, starts: readonly Started[]) {
  expect(() => approval(frame, starts)).toThrow(new DesktopError("denied"))
}

test("R05-AC4 도착 순서와 무관하게 유일한 실제 시작만 연결하고 중복과 누락은 거절한다", () => {
  const other = { ...read, toolCallId: "C2", args: { path: "나.txt" } }
  expect(approval(request, [other, read])).toBe(read)
  denied(request, [other])
  denied(request, [read, { ...read, toolCallId: "C3" }])
})

test("R05-AC2 도구·제목·세 선택지 또는 승인 요청 형식이 다르면 거절한다", () => {
  for (const change of [
    { type: "host_tool_call" },
    { id: "" },
    { id: 1 },
    { method: "form" },
    { approval: false },
    { timeout: 1000 },
    { options: ["Approve", "Deny"] },
    { options: ["Deny", request.options[1], "Approve"] },
    { options: ["Approve", "Approve desk_change for this session", "Deny"] },
    { options: [...request.options, "Approve all"] },
    { title: request.title.replace("desk_read", "desk_change") },
    { title: `${request.title}\n` },
  ])
    denied({ ...request, ...change }, [read])
  denied({ title: request.title }, [read])
  denied(select("ask", '{\n  "path": "가.txt"\n}'), [{ ...read, toolName: "ask" }])
})

test("R05-AC2 여러 줄의 들여쓰기·이스케이프를 대조하고 정규화로 겹친 호출은 구분하지 않는다", () => {
  const args = { path: "가.txt", text: '안녕\t첫\r\n둘\t셋\r넷\n"\\끝"\n\\n\u007f', before: null }
  const change = { toolCallId: "C1", toolName: "desk_change", args }
  const frame = select(
    "desk_change",
    String.raw`{
  "path": "가.txt",
  "text": "
    안녕   첫
    둘   셋
    넷
    \"\\끝\"
    \\n
  ",
  "before": null
}`,
  )
  expect(approval(frame, [change])).toBe(change)
  denied(select("desk_change", JSON.stringify(args, null, 2)), [change])
  for (const text of [
    args.text.replace("\t", "   "),
    args.text.replace("\r\n", "\n"),
    args.text.slice(0, -1),
  ])
    denied(frame, [change, { ...change, toolCallId: "C2", args: { ...args, text } }])
})

test("R05-AC2 계획과 중첩 Todo는 원래 키·배열 순서 및 보충 문자를 보존한다", () => {
  const plan = {
    toolCallId: "C1",
    toolName: "desk_plan",
    args: { steps: ["한\ud83d\udc69\u200d\ud83d\udcbb", "둘"], goal: "계획" },
  }
  const todo = {
    toolCallId: "C2",
    toolName: "desk_todo",
    args: { phases: [{ tasks: [{ status: "pending", content: "요약" }], name: "준비" }] },
  }
  for (const start of [plan, todo]) {
    const frame = select(start.toolName, JSON.stringify(start.args, null, 2))
    expect(approval(frame, [plan, todo])).toBe(start)
  }
  denied(select("desk_plan", JSON.stringify({ goal: "계획", steps: plan.args.steps }, null, 2)), [
    plan,
  ])
})

const prefix = '{\n  "path": "가.txt",\n  "before": null,\n  "text": "'

function create(text: string) {
  return { toolCallId: "C1", toolName: "desk_change", args: { path: "가.txt", before: null, text } }
}

test("R05-AC2 헤더를 제외한 본문 2000자는 그대로, 2001자는 정확한 생략 표기만 받는다", () => {
  const text = "한".repeat(2000 - prefix.length - 3)
  const exact = create(text)
  expect(approval(select("desk_change", `${prefix}${text}"\n}`), [exact])).toBe(exact)

  const longer = create(`${text}글`)
  const cut = `${prefix}${text}글"\n`
  expect(approval(select("desk_change", `${cut}[…1ch elided…]`), [longer])).toBe(longer)
  denied(select("desk_change", `${cut}[…2ch elided…]`), [longer])
  denied(select("desk_change", `${cut}}`), [longer])
})

test("R05-AC4 UTF-16 상위 서로게이트에서 잘려도 원문을 돌려주고 생략 부분이 겹치면 거절한다", () => {
  const text = "한".repeat(1999 - prefix.length)
  const first = create(`${text}𠀀나`)
  const other = { ...create(`${text}𠀀다`), toolCallId: "C2" }
  const frame = select("desk_change", `${prefix}${text}\ud840[…5ch elided…]`)
  expect(approval(frame, [first])).toBe(first)
  denied(frame, [first, other])
})
