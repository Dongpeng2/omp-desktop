// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest"
import type { ToolAnswer, ToolCall, ToolRequest } from "../shared/tools"
import { ToolRequestDialog } from "./ToolRequestDialog"

beforeAll(() => {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true
    },
    close(this: HTMLDialogElement) {
      this.open = false
    },
  })
})
afterEach(cleanup)
afterAll(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal")
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close")
})

function open(request: ToolRequest, ko = false, call?: ToolCall) {
  const onHide = vi.fn()
  const onAnswer = vi.fn<(value: ToolAnswer) => Promise<void>>().mockResolvedValue(undefined)
  const user = userEvent.setup()
  render(<ToolRequestDialog {...{ request, ko, call, onAnswer, onHide }} />)
  return { user, onAnswer, onHide }
}

const id = crypto.randomUUID()
const question: ToolRequest = {
  kind: "question",
  id,
  question: {
    items: [
      { kind: "description", text: "변경 사항을 요약하세요." },
      { kind: "text", label: "제목", name: "title", value: "", required: true },
    ],
  },
}

test("R05-AC3 한글 조합과 Enter는 질문에 답하지 않고 명시적으로 보낸 제목만 전달한다", async () => {
  const { onAnswer, user } = open(question, true)
  const input = screen.getByRole("textbox", { name: "제목" })
  expect(screen.getByRole("dialog").textContent).toContain("변경 사항을 요약하세요.")
  fireEvent.compositionStart(input)
  fireEvent.change(input, { target: { value: "변경 제목" } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  fireEvent.compositionEnd(input)
  await user.click(input)
  await user.keyboard("{Enter}")
  expect(onAnswer).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "답변 보내기" }))
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ title: "변경 제목" })
})

test("R05-AC3 필수 그룹과 범위·간격을 확인하고 단일 값과 복수 선택을 구분한다", async () => {
  const options = [
    { label: "Alpha", value: "a", selected: false },
    { label: "Beta", value: "b", selected: true },
  ]
  const { onAnswer, user } = open({
    kind: "question",
    id,
    question: {
      items: [
        { kind: "number", name: "rate", label: "Rate", required: true, min: 1, max: 2, step: 0.1 },
        { kind: "number", name: "estimate", label: "Estimate", required: false, value: 2.75 },
        {
          kind: "date",
          name: "day",
          label: "Day",
          required: true,
          min: "2026-01-01",
          value: "2026-01-02",
        },
        { kind: "email", name: "email", label: "Contact", required: true, value: "a@example.org" },
        { kind: "url", name: "link", label: "Site", required: false, value: "https://example.org" },
        {
          kind: "textarea",
          name: "notes",
          label: "Notes",
          required: true,
          value: "A\nB",
          minLength: 2,
        },
        {
          kind: "radio",
          name: "version",
          label: "Version",
          required: true,
          multiple: false,
          options,
        },
        { kind: "description", text: "Select the builds to publish." },
        {
          kind: "checkbox",
          name: "builds",
          label: "Builds",
          required: true,
          multiple: true,
          options,
        },
        {
          kind: "checkbox",
          name: "sign",
          label: "Sign",
          required: false,
          multiple: true,
          options: [{ label: "Signed", value: "yes", selected: true }],
        },
        {
          kind: "checkbox",
          name: "notify",
          label: "Notify",
          required: false,
          multiple: true,
          options: [{ label: "By email", value: "on", selected: false }],
        },
        {
          kind: "select",
          name: "channel",
          label: "Channel",
          required: true,
          multiple: false,
          options,
        },
        {
          kind: "select",
          name: "copies",
          label: "Copies",
          required: false,
          multiple: true,
          options,
        },
      ],
    },
  })
  const send = screen.getByRole("button", { name: "Send answer" })
  const rate = screen.getByRole("spinbutton", { name: "Rate" })
  for (const value of ["", "2.1", "1.05"]) {
    fireEvent.change(rate, { target: { value } })
    await user.click(send)
    expect(onAnswer).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(rate)
  }
  fireEvent.change(rate, { target: { value: "1.1" } })
  await user.click(screen.getByRole("checkbox", { name: "Beta" }))
  await user.click(send)
  expect(onAnswer).not.toHaveBeenCalled()
  await user.click(screen.getByRole("checkbox", { name: "Alpha" }))
  await user.selectOptions(screen.getByRole("listbox", { name: "Copies" }), ["a", "b"])
  await user.click(send)
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    rate: 1.1,
    estimate: 2.75,
    day: "2026-01-02",
    email: "a@example.org",
    link: "https://example.org",
    notes: "A\nB",
    version: "b",
    builds: ["a"],
    sign: "yes",
    channel: "b",
    copies: ["a", "b"],
  })
})

test("R05-AC4 닫기와 Esc는 숨기기만 하고 취소만 빈 응답을 전달한다", async () => {
  const { user, onAnswer, onHide } = open(question)
  fireEvent(screen.getByRole("dialog"), new Event("cancel"))
  await user.click(screen.getByRole("button", { name: "Close" }))
  expect(onHide).toHaveBeenCalledTimes(2)
  expect(onAnswer).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith(null)
})

test("R05-AC4 전송 중에는 중복 처리를 막고 거절되면 입력을 보존해 다시 시도한다", async () => {
  const { user, onAnswer, onHide } = open(question)
  const pending = Promise.withResolvers<void>()
  onAnswer.mockReturnValueOnce(pending.promise)
  const title = screen.getByRole("textbox")
  await user.type(title, "Draft")
  const send = screen.getByRole("button", { name: "Send answer" })
  await user.dblClick(send)
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ title: "Draft" })
  await act(async () => pending.reject(new Error("internal exception")))
  expect(screen.getByRole("alert").textContent).not.toContain("internal exception")
  expect(onHide).not.toHaveBeenCalled()
  await user.type(title, " 2")
  await user.click(send)
  expect(onAnswer).toHaveBeenLastCalledWith({ title: "Draft 2" })
})

const change: ToolCall = {
  id: crypto.randomUUID(),
  status: "waiting",
  name: "desk_change",
  started: 1,
  target: "src/index.ts",
  input: '{"path":"src/index.ts","text":"<button>review</button>"}',
}
const permission: ToolRequest = {
  kind: "permission",
  id,
  call: change.id,
  options: ["Approve", "Approve desk_change for this session", "Deny"],
}

test("R05-AC2 OMP가 제시한 순서와 전문을 유지하고 일괄 승인 대신 명시한 거절을 전달한다", async () => {
  const { user, onAnswer } = open(permission, true, change)
  expect(screen.getByText("src/index.ts")).toBeTruthy()
  expect(screen.getByText('{"path":"src/index.ts","text":"<button>review</button>"}')).toBeTruthy()
  expect(
    screen
      .getAllByRole("button")
      .slice(1)
      .map((button) => button.textContent),
  ).toEqual(permission.options)
  await user.click(screen.getByRole("button", { name: permission.options[1] }))
  expect(onAnswer).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Deny" }))
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith("Deny")
})

test.each([
  { id: crypto.randomUUID() },
  { input: undefined },
  { target: undefined },
  { status: "done" as const },
  { name: "ask" as const },
  { name: "desk_read" as const },
])("R05-AC4 요청에 맞지 않는 호출은 승인할 수 없다: %j", async (patch) => {
  const { user, onAnswer } = open(permission, false, { ...change, ...patch })
  expect(screen.getByRole("alert").textContent).toMatch(/verify/i)
  const approve = screen.queryByRole("button", { name: "Approve" })
  if (approve) await user.click(approve)
  expect(onAnswer).not.toHaveBeenCalled()
})

test("R05-AC2 현재 세션의 계획 제안은 경로가 없어도 한 번만 승인한다", async () => {
  const { user, onAnswer } = open(
    { ...permission, options: ["Approve", "Approve desk_plan for this session", "Deny"] },
    false,
    {
      ...change,
      name: "desk_plan",
      input: '{"goal":"Review","steps":["Check"]}',
      target: undefined,
    },
  )
  expect(screen.getByText("Current session")).toBeTruthy()
  await user.dblClick(screen.getByRole("button", { name: "Approve" }))
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith("Approve")
})

test.each([
  ["Allow once", "Approve"],
  ["Allow and remember", "Remember"],
  ["Deny", null],
])("R05-AC2 파일 읽기의 전체 경로와 해시를 확인하고 결정한다: %s", async (label, expected) => {
  const path = "src/design/notes.txt"
  const hash = "af".repeat(32)
  const { user, onAnswer } = open({ kind: "read", id, hash, path })
  expect(screen.getByText(path)).toBeTruthy()
  expect(screen.getByText(hash)).toBeTruthy()
  await user.keyboard("{Enter}")
  expect(onAnswer).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: label }))
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith(expected)
})

test.each([
  [null, "", "Create file", "No file", "Empty file"],
  ["previous", "<button>new</button>", "Replace file", "previous", "<button>new</button>"],
  ["", null, "Delete file", "Empty file", "No file"],
])(
  "R05-AC2 파일 없음과 빈 파일을 구분하고 실제 변경을 명시한다: %s → %s",
  async (before, after, label, oldText, newText) => {
    const { user, onAnswer } = open({ kind: "write", id, path: "notes.txt", before, after })
    expect(screen.getByRole("region", { name: "Before" }).textContent).toContain(oldText)
    expect(screen.getByRole("region", { name: "After" }).textContent).toContain(newText)
    await user.keyboard("{Enter}")
    expect(onAnswer).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: label }))
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith("Approve")
  },
)
