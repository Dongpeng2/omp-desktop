// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest"
import type { ToolCall, ToolState } from "../shared/tools"
import { TodoPanel, ToolActivity } from "./ToolActivity"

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
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
afterAll(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal")
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close")
})

const tools: ToolState = {
  mode: "implement",
  calls: [],
  todos: [],
  requests: [],
  remembered: false,
}
const read: ToolCall = {
  id: "read",
  name: "desk_read",
  target: "src/guide.txt",
  status: "done",
  started: 1000,
  ended: 3750,
  input: '{\n  "path": "src/guide.txt"\n}',
  output: '<img src="example">\n  한글  ',
}
const onForget = async () => {}

test("R05-AC1·2 보호한 파일을 현재 세션이라고 표시하지 않고 상세에도 보호 사유를 남긴다", async () => {
  const user = userEvent.setup()
  const call: ToolCall = {
    id: "blocked",
    name: "desk_change",
    started: 1000,
    ended: 1350,
    status: "failed",
    problem: "denied",
  }
  render(<ToolActivity ko tools={{ ...tools, calls: [call] }} onForget={onForget} />)
  await user.click(screen.getByRole("button", { name: /desk_change.*보호된 파일.*도구 실패/ }))
  const dialog = screen.getByRole("dialog")
  expect(dialog.textContent).toContain("보호된 파일")
  expect(dialog.textContent).not.toContain("현재 세션")
  expect(dialog.textContent).toContain("거절")
})

test("R05-AC1 완료 요약을 열어야 입력과 결과를 원문 그대로 확인한다", async () => {
  const user = userEvent.setup()
  render(<ToolActivity ko tools={{ ...tools, calls: [read] }} onForget={onForget} />)
  const summary = screen.getByRole("button", { name: /desk_read.*src\/guide.txt.*완료.*2.75초/ })
  expect(document.body.textContent).not.toContain(read.output)
  expect(document.body.textContent).not.toContain(read.input)
  summary.focus()
  await user.keyboard("{Enter}")
  const dialog = screen.getByRole("dialog", { name: "도구 실행 기록" })
  expect(dialog.textContent).toContain(read.input)
  expect(dialog.textContent).toContain(read.output)
  expect(dialog.querySelector("img")).toBeNull()
  await user.click(within(dialog).getByRole("button", { name: "닫기" }))
  expect(screen.queryByRole("dialog")).toBeNull()
})

test("R05-AC1·2 실행과 승인 대기 중 경과 시간이 갱신되고 증거 없는 변경 종료는 완료가 아니다", () => {
  vi.useFakeTimers()
  vi.setSystemTime(5000)
  const change: ToolCall = {
    id: "write",
    name: "desk_change",
    target: "plan.txt",
    started: 1000,
    status: "running",
  }
  const view = (call: ToolCall) => (
    <ToolActivity ko={false} tools={{ ...tools, calls: [call, read] }} onForget={onForget} />
  )
  const { rerender } = render(view(change))
  expect(screen.getByRole("button", { name: /desk_change.*Running.*4s/ })).toBeTruthy()
  rerender(view({ ...change, status: "waiting" }))
  act(() => vi.advanceTimersByTime(2000))
  expect(screen.getByRole("button", { name: /Awaiting approval.*6s/ })).toBeTruthy()
  rerender(view({ ...change, status: "unverified", ended: 7100 }))
  act(() => vi.advanceTimersByTime(5000))
  expect(screen.getByRole("button", { name: /desk_change.*Change unverified.*6.1s/ })).toBeTruthy()
})

test("R05-AC1 후속 오류에도 실제 파일 변경은 남고 다른 호출의 취소와 완료를 구분한다", async () => {
  const user = userEvent.setup()
  const change: ToolCall = {
    id: "write",
    name: "desk_change",
    target: "src/notes.txt",
    status: "failed",
    problem: "disconnected",
    applied: { path: "src/notes.txt", before: null, after: "b".repeat(64) },
    started: 3000,
    ended: 4100,
  }
  const calls: ToolCall[] = [
    change,
    { id: "cancel", name: "ask", status: "cancelled", started: 4200, ended: 4800 },
    read,
  ]
  render(<ToolActivity ko tools={{ ...tools, calls }} onForget={onForget} />)
  await user.click(screen.getByRole("button", { name: /파일 생성됨.*실패/ }))
  const dialog = screen.getByRole("dialog")
  const history = within(dialog)
  expect(history.getByText("파일 없음")).toBeTruthy()
  expect(history.getByText("b".repeat(64))).toBeTruthy()
  expect(history.getByText(/연결을 확인/)).toBeTruthy()
  expect(history.getByRole("button", { name: /ask.*취소됨/ })).toBeTruthy()
  expect(dialog.textContent).not.toContain(read.output)
  await user.click(history.getByRole("button", { name: /desk_read.*완료/ }))
  expect(dialog.textContent).toContain(read.output)
})

test("R05-AC4 호출 시작 전 표시할 수 없는 폼도 취소 이유를 알린다", () => {
  const rejected: ToolState = { ...tools, problem: "unsupported" }
  const { rerender } = render(<ToolActivity ko tools={rejected} onForget={onForget} />)
  expect(screen.getByRole("alert").textContent).toMatch(/질문.*표시.*취소/)
  rerender(<ToolActivity ko={false} tools={rejected} onForget={onForget} />)
  expect(screen.getByRole("alert").textContent).toMatch(/form.*cancelled/)
  rerender(<ToolActivity ko tools={tools} onForget={onForget} />)
  expect(document.body.textContent).toBe("")
})

test("R05-AC6 단계별 할 일 변경과 재개 시 포기를 제외한 현재 완료 수를 표시한다", async () => {
  const user = userEvent.setup()
  const todos: ToolState["todos"] = [
    {
      name: "준비",
      tasks: [
        { content: "자료 읽기", status: "completed" },
        { content: "예전 방식", status: "abandoned" },
      ],
    },
    {
      name: "검토",
      tasks: [
        { content: "초안 대조", status: "in_progress" },
        { content: "보고", status: "pending" },
      ],
    },
  ]
  const view = (todos: ToolState["todos"]) => (
    <ToolActivity ko tools={{ ...tools, todos }} onForget={onForget} />
  )
  const { rerender } = render(view(todos))
  expect(screen.queryByText("자료 읽기")).toBeNull()
  await user.click(screen.getByRole("button", { name: /할 일.*1\/3 완료.*포기 1/ }))
  const prep = within(screen.getByRole("region", { name: "준비" }))
  expect(prep.getByRole("list").textContent).toMatch(/완료.*자료 읽기.*포기.*예전 방식/)
  const review = within(screen.getByRole("region", { name: "검토" }))
  expect(review.getByRole("list").textContent).toMatch(/진행 중.*초안 대조.*대기.*보고/)
  rerender(
    view([
      {
        name: "준비",
        tasks: [
          { content: "자료 읽기", status: "in_progress" },
          { content: "다시 확인", status: "pending" },
        ],
      },
    ]),
  )
  expect(screen.getByRole("dialog", { name: /0\/2 완료/ })).toBeTruthy()
  expect(screen.queryByText("예전 방식")).toBeNull()
  expect(screen.getByText("다시 확인")).toBeTruthy()
  rerender(view([{ name: "준비", tasks: [] }]))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(screen.queryByRole("button")).toBeNull()
})

test("R05-AC2 기억한 읽기 권한만 명시적으로 해제하고 실패 시 다시 시도한다", async () => {
  const user = userEvent.setup()
  const pending = Promise.withResolvers<void>()
  const forget = vi.fn(async () => {}).mockReturnValueOnce(pending.promise)
  const remembered = { ...tools, remembered: true }
  const { rerender } = render(<ToolActivity ko={false} tools={remembered} onForget={forget} />)
  const clear = screen.getByRole("button", { name: "Clear remembered read permissions" })
  await user.dblClick(clear)
  expect(forget).toHaveBeenCalledOnce()
  await act(async () => pending.reject(new Error("internal failure")))
  expect(screen.getByRole("alert").textContent).toMatch(/Could not clear.*Try again/)
  await user.click(clear)
  expect(forget).toHaveBeenCalledTimes(2)
  rerender(<ToolActivity ko={false} tools={tools} onForget={forget} />)
  expect(screen.queryByRole("button")).toBeNull()
  expect(screen.queryByRole("alert")).toBeNull()
})

test("R05-AC6 같은 제목의 단계·포기·빈 단계와 마지막 32단계 64번째 항목을 각각 읽는다", async () => {
  const user = userEvent.setup()
  const panel = document.createElement("div")
  const long = "a".repeat(1024)
  const phases: ToolState["todos"] = Array.from({ length: 32 }, () => ({ name: "검토", tasks: [] }))
  phases[0] = {
    name: "확인",
    tasks: [
      { content: "자료 읽기", status: "completed" },
      { content: "**원문** <img src=x>", status: "in_progress" },
      { content: "과거 방식", status: "abandoned" },
    ],
  }
  phases[2] = { name: "검토", tasks: [{ content: "보류", status: "abandoned" }] }
  phases[31] = {
    name: "마지막",
    tasks: Array.from({ length: 64 }, (_, i) => ({
      content: i === 63 ? long : `확인 ${i}`,
      status: "pending",
    })),
  }
  const mounted = (target: HTMLElement | null, todos: ToolState["todos"]) => (
    <TodoPanel ko target={target} phases={todos} syncing={false} connected />
  )
  const { rerender } = render(mounted(panel, []))
  expect(panel.textContent).toContain("아직 할 일이 없습니다")
  rerender(mounted(panel, phases))
  const view = within(panel)
  const prep = view.getByRole("button", { name: /^I\. 확인.*1\/2.*포기 1/ })
  const empty = view.getByRole("button", { name: /^II\. 검토$/ })
  const skipped = view.getByRole("button", { name: /^III\. 검토.*포기 1/ })
  expect(view.getByRole("button", { name: /^IV\. 검토$/ }).getAttribute("aria-expanded")).toBe(
    "false",
  )
  expect(view.getByRole("button", { name: /^IX\. 검토$/ })).toBeTruthy()
  expect(panel.textContent).not.toContain("0/0")
  expect(prep.getAttribute("aria-expanded")).toBe("true")
  expect(view.getByText("**원문** <img src=x>")).toBeTruthy()
  expect(view.queryByRole("img")).toBeNull()
  await user.click(empty)
  expect(view.getByText("이 단계에 할 일이 없습니다.")).toBeTruthy()
  await user.click(skipped)
  expect(view.getByText("보류")).toBeTruthy()
  await user.click(prep)
  await user.click(view.getByRole("button", { name: /^XXXII\. 마지막.*0\/64/ }))
  expect(view.getByText(long)).toBeTruthy()
  rerender(mounted(null, phases))
  expect(panel.textContent).toBe("")
  rerender(mounted(panel, phases))
  expect(view.getByRole("button", { name: /^I\. 확인/ }).getAttribute("aria-expanded")).toBe(
    "false",
  )
  expect(view.getByText(long)).toBeTruthy()
  rerender(
    mounted(panel, [{ name: "다른 단계", tasks: [{ content: "시작", status: "in_progress" }] }]),
  )
  expect(view.getByText("시작")).toBeTruthy()
  expect(view.queryByText(long)).toBeNull()
})
