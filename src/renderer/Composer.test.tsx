// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { type ComponentProps, useState } from "react"
import { afterEach, expect, test, vi } from "vitest"
import type { ChatState, Options } from "../shared/chat"
import { Composer } from "./Composer"

afterEach(cleanup)

const chat: ChatState = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  generation: crypto.randomUUID(),
  seq: 1,
  phase: "idle",
  queue: [],
  held: [],
  messages: [],
}
const options: Options = {
  model: { provider: "vllm", id: "gamma" },
  models: [
    { provider: "vllm", id: "gamma", name: "Gamma", reasoning: true },
    { provider: "vllm", id: "alpha", name: "Alpha", reasoning: false },
  ],
  thinking: "low",
  levels: ["low", "high"],
  confirmed: true,
}
function props() {
  return {
    ko: true,
    body: "",
    chat,
    options,
    pending: false,
    connected: true,
    mode: "always-ask" as const,
    onBody: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onChoose: vi.fn(),
    onPermission: vi.fn(),
    onRemove: vi.fn(),
    onResolve: vi.fn(),
    onRetry: vi.fn(),
  }
}

test("R04-AC4 추론 없는 모델의 off 단일 후보와 미지정 상태는 별도 선택 없이 전송한다", async () => {
  const p = props()
  render(
    <Composer
      {...p}
      body="다음 요청"
      options={{
        ...options,
        model: { provider: "vllm", id: "alpha" },
        levels: ["off"],
        thinking: undefined,
      }}
    />,
  )
  expect(screen.queryByRole("combobox", { name: "추론 수준" })).toBeNull()
  await userEvent.setup().click(screen.getByRole("button", { name: "전송" }))
  expect(p.onSend).toHaveBeenCalledTimes(1)
})
function Draft(actions: ComponentProps<typeof Composer>) {
  const [body, change] = useState("")
  return <Composer {...actions} body={body} onBody={change} />
}

test("R04-AC1 한글 확정·빈 입력·키 반복은 전송하지 않고 Shift+Enter로 줄을 바꾼 뒤 한 번만 보낸다", async () => {
  const user = userEvent.setup()
  const actions = props()
  render(<Draft {...actions} />)
  const input = screen.getByRole("textbox", { name: "메시지" })
  const send = screen.getByRole("button", { name: "전송" })
  await user.type(input, "  {Enter}")
  await user.click(send)
  await user.clear(input)
  fireEvent.compositionStart(input)
  await user.keyboard("한글")
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  await user.click(send)
  fireEvent.compositionEnd(input)
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  await user.click(input)
  await user.keyboard("{Shift>}{Enter}{/Shift}다음 줄")
  expect(input).toHaveProperty("value", "한글\n다음 줄")
  expect(actions.onSend).not.toHaveBeenCalled()
  await user.keyboard("{Enter}")
  fireEvent.keyDown(input, { key: "Enter", repeat: true })
  expect(actions.onSend.mock.calls).toEqual([["prompt"]])
})

test("R04-AC4 전송 전 모델을 확인하고 거절된 변경은 이전 모델·추론·권한을 유지한다", async () => {
  const user = userEvent.setup()
  const p = { ...props(), body: "작업 요약" }
  const view = render(<Composer {...p} options={{ ...options, confirmed: false }} />)
  const input = screen.getByRole("textbox", { name: "메시지" })
  await user.type(input, "{Enter}")
  expect(p.onSend).not.toHaveBeenCalled()
  expect(screen.getByText(/대화 이력.*작업 경로/)).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "이 모델 사용" }))
  expect(p.onChoose).toHaveBeenCalledWith(options.model, "low")
  view.rerender(<Composer {...p} />)
  await user.click(screen.getByRole("button", { name: "전송" }))
  expect(p.onSend).toHaveBeenCalledWith("prompt")
  const model = screen.getByRole("combobox", { name: "모델" })
  await user.selectOptions(model, "vllm/alpha")
  expect(p.onChoose).toHaveBeenLastCalledWith({ provider: "vllm", id: "alpha" })
  expect(screen.getByRole("option", { selected: true, name: "vllm/gamma" })).toBeTruthy()
  await user.selectOptions(screen.getByRole("combobox", { name: "추론 수준" }), "high")
  expect(p.onChoose).toHaveBeenLastCalledWith(options.model, "high")
  expect(screen.getByRole("option", { selected: true, name: "low" })).toBeTruthy()
  await user.selectOptions(screen.getByRole("combobox", { name: "프로젝트 권한" }), "write")
  expect(p.onPermission).toHaveBeenCalledWith("write")
  expect(screen.getByRole("option", { selected: true, name: /쓰기·실행 전 확인/ })).toBeTruthy()
  view.rerender(
    <Composer
      {...p}
      options={{
        ...options,
        model: { provider: "vllm", id: "alpha" },
        levels: [],
        thinking: undefined,
      }}
    />,
  )
  expect(screen.getByRole("option", { selected: true, name: "vllm/alpha" })).toBeTruthy()
  expect(screen.queryByRole("option", { name: "high" })).toBeNull()
  view.rerender(<Composer {...p} pending />)
  for (const picker of screen.getAllByRole("combobox"))
    expect(picker).toHaveProperty("disabled", true)
  expect(input).toHaveProperty("value", "작업 요약")
})

const running: ChatState = { ...chat, phase: "running", runId: crypto.randomUUID() }

test("R04-AC5 접수와 실행 중에는 새 입력을 허용하되 설정을 잠그고 확인된 종료·오류를 구별한다", async () => {
  const p = { ...props(), ko: false, body: "next question" }
  const view = render(<Composer {...p} pending chat={{ ...running, phase: "starting" }} />)
  const input = screen.getByRole("textbox", { name: "Message" })
  fireEvent.change(input, { target: { value: "edited" } })
  expect(p.onBody).toHaveBeenCalledWith("edited")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(p.onSend).not.toHaveBeenCalled()
  expect(screen.getByRole("status").textContent).toMatch(/Starting/)
  view.rerender(<Composer {...p} chat={running} />)
  expect(screen.getByRole("status").textContent).toMatch(/Running/)
  for (const picker of screen.getAllByRole("combobox"))
    expect(picker).toHaveProperty("disabled", true)
  view.rerender(<Composer {...p} chat={{ ...chat, phase: "completed" }} />)
  expect(screen.getByRole("status").textContent).toMatch(/Completed/)
  view.rerender(<Composer {...p} chat={{ ...chat, phase: "error" }} />)
  expect(screen.getByRole("status").textContent).toMatch(/failed/)
  expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", false)
})

test("R04-AC6 중단 요청 뒤 확인 전에는 전송하지 않고 연결이 끊겨도 편집과 재조회만 허용한다", async () => {
  const p = { ...props(), body: "다음 질문" }
  const user = userEvent.setup()
  const view = render(<Composer {...p} chat={running} />)
  const input = screen.getByRole("textbox", { name: "메시지" })
  await user.click(screen.getByRole("button", { name: "중단" }))
  expect(p.onStop).toHaveBeenCalledOnce()
  view.rerender(<Composer {...p} chat={{ ...running, phase: "stopping" }} />)
  expect(screen.getByRole("status").textContent).toContain("중단 요청 중")
  expect(screen.getByRole("button", { name: "중단" })).toHaveProperty("disabled", true)
  fireEvent.keyDown(input, { key: "Enter" })
  view.rerender(
    <Composer
      {...p}
      chat={{ ...running, phase: "unknown", warning: "disconnected" }}
      connected={false}
      options={undefined}
    />,
  )
  expect(screen.getByRole("alert").textContent).toMatch(/연결.*이력/)
  expect(input).toHaveProperty("value", "다음 질문")
  fireEvent.change(input, { target: { value: "보관할 초안" } })
  expect(p.onBody).toHaveBeenCalledWith("보관할 초안")
  fireEvent.keyDown(input, { key: "Enter" })
  await user.click(screen.getByRole("button", { name: "다시 확인" }))
  expect(p.onRetry).toHaveBeenCalledOnce()
  view.rerender(<Composer {...p} chat={{ ...chat, phase: "aborted" }} />)
  expect(screen.getByRole("status").textContent).toContain("중단됨")
  expect(p.onSend).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: "Enter" })
  expect(p.onSend.mock.calls).toEqual([["prompt"]])
})

test("R04-AC6 미확인 입력은 이력과 대조하고 빈 초안에만 가져오며 처리 중 편집을 잠근다", async () => {
  const user = userEvent.setup()
  const p = { ...props(), ko: false }
  const id = crypto.randomUUID()
  const held: ChatState = {
    ...chat,
    phase: "unknown",
    held: [
      { id, runId: crypto.randomUUID(), kind: "prompt", body: "first", reason: "unknown" },
      {
        id: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        kind: "followUp",
        body: "second",
        reason: "returned",
      },
    ],
  }
  const view = render(<Composer {...p} chat={held} body="draft" />)
  const input = screen.getByRole("textbox", { name: "Message" })
  fireEvent.keyDown(input, { key: "Enter" })
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveProperty("disabled", true)
  expect(screen.getByText(/check.*history/i)).toBeTruthy()
  const take = screen.getByRole("button", { name: "Move to input", description: "first" })
  expect(take).toHaveProperty("disabled", true)
  expect(screen.getByText("second")).toBeTruthy()
  view.rerender(<Composer {...p} chat={held} />)
  await user.click(take)
  expect(p.onResolve).toHaveBeenCalledWith(id, "take")
  view.rerender(<Composer {...p} chat={held} pending locked />)
  await user.type(input, "new")
  expect(p.onBody).not.toHaveBeenCalled()
  view.rerender(
    <Composer {...p} chat={{ ...held, phase: "aborted", held: held.held.slice(1) }} body="first" />,
  )
  expect(input).toHaveProperty("value", "first")
  await user.click(screen.getByRole("button", { name: "Discard" }))
  expect(p.onResolve).toHaveBeenLastCalledWith(held.held[1]?.id, "discard")
  expect(p.onSend).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: "Enter" })
  expect(p.onSend).toHaveBeenCalledWith("prompt")
})

test.each([
  {
    ko: true,
    steer: "추가 지시",
    follow: "후속 요청",
    priority: /OMP.*충돌.*추가 지시.*우선.*모델/,
  },
  {
    ko: false,
    steer: "Steer",
    follow: "Follow-up",
    priority: /OMP.*model.*prioritize steering.*conflicting instructions/,
  },
])(
  "R04-AC7 등록 전에만 입력과 두 전송 방식에 우선순위를 알린다: $steer",
  ({ ko, steer, follow, priority }) => {
    const p = { ...props(), ko, body: "next" }
    const view = render(<Composer {...p} />)
    expect(screen.queryByText(priority)).toBeNull()
    view.rerender(<Composer {...p} chat={running} />)
    expect(screen.getByRole("textbox", { description: priority })).toHaveProperty("value", p.body)
    for (const name of [steer, follow])
      expect(screen.getByRole("button", { name, description: priority })).toHaveProperty(
        "disabled",
        false,
      )
  },
)

test("R04-AC7 실행 중 Enter는 후속 요청이며 지시와 등록순을 구별하고 대기 중인 한 건만 제거한다", async () => {
  const user = userEvent.setup()
  const p = { ...props(), body: "새 내용" }
  const id = crypto.randomUUID()
  const queued: ChatState = {
    ...running,
    queue: [
      { id: crypto.randomUUID(), body: "먼저 보낸 내용", kind: "followUp", removable: false },
      { id, body: "같은 내용", kind: "steer", removable: true },
      { id: crypto.randomUUID(), body: "같은 내용", kind: "steer", removable: false },
    ],
  }
  const view = render(<Composer {...p} chat={queued} />)
  const input = screen.getByRole("textbox", { name: "메시지", description: /Enter.*후속 요청/ })
  expect(screen.getByText(/종료.*즉시/)).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "추가 지시" }))
  await user.click(screen.getByRole("button", { name: "후속 요청" }))
  fireEvent.keyDown(input, { key: "Enter" })
  expect(p.onSend.mock.calls).toEqual([["steer"], ["followUp"], ["followUp"]])
  const rows = screen.getAllByRole("listitem")
  expect(rows[0]?.textContent).toMatch(/후속 요청.*먼저 보낸 내용/)
  expect(rows[1]?.textContent).toMatch(/추가 지시.*같은 내용/)
  const remove = screen.getAllByRole("button", { name: "대기에서 제거" })
  for (const button of remove) await user.click(button)
  expect(p.onRemove.mock.calls).toEqual([[id]])
  expect(screen.getAllByText("같은 내용")).toHaveLength(2)
  view.rerender(<Composer {...p} chat={{ ...queued, warning: "profile" }} />)
  expect(screen.getByRole("alert").textContent).toContain("프로필")
  fireEvent.keyDown(input, { key: "Enter" })
  await user.click(screen.getByRole("button", { name: "추가 지시" }))
  await user.click(screen.getByRole("button", { name: "중단" }))
  expect(p.onStop).toHaveBeenCalledOnce()
  expect(p.onSend).toHaveBeenCalledTimes(3)
})
