// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest"
import { PlanDialog } from "./PlanDialog"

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

const plan = {
  goal: " 글 정리 ",
  steps: ["요약  추가", "표 검토"],
  text: " 글 정리 \n\n1. 요약  추가\n2. 표 검토",
  revision: 7,
}

function setup() {
  const props = {
    ko: true,
    plan,
    ready: true,
    draftEmpty: true,
    onEdit: vi.fn(async () => {}),
    onReject: vi.fn(async () => {}),
    onReview: vi.fn(async () => ({ id: "review-7", plan: structuredClone(plan) })),
    onImplement: vi.fn(async () => {}),
    onRevise: vi.fn(),
    onClose: vi.fn(),
  }
  return { props, user: userEvent.setup() }
}

function button(name: string) {
  return screen.getByRole("button", { name })
}

test("R05-AC5 검토한 요청 전문을 그대로 보여 주고 별도 실행 버튼으로만 한 번 보낸다", async () => {
  const { props, user } = setup()
  render(<PlanDialog {...props} />)
  button("요청 검토").focus()
  await user.keyboard("{Enter}{Enter}")
  expect(screen.getByText(plan.text, { normalizer: (value) => value })).toBeTruthy()
  expect(screen.getByText(/파일 권한/)).toBeTruthy()
  expect(props.onImplement).not.toHaveBeenCalled()
  await user.dblClick(button("승인 창 열기"))
  expect(props.onImplement).toHaveBeenCalledExactlyOnceWith("review-7", 7)
})

test.each([
  { revision: 8 },
  { text: plan.text.trim() },
  { goal: plan.goal.trim() },
  { steps: [...plan.steps].reverse() },
  { steps: plan.steps.slice(0, 1) },
])("R05-AC5 검토 응답이 화면의 계획과 다르면 구현을 막는다: %o", async (change) => {
  const { props, user } = setup()
  props.onReview.mockResolvedValueOnce({ id: "different", plan: { ...plan, ...change } })
  render(<PlanDialog {...props} />)
  await user.click(button("요청 검토"))
  expect(screen.queryByRole("button", { name: "구현 시작" })).toBeNull()
  expect(screen.getByRole("alert").textContent).toContain("다시")
})

test.each([
  [{ draftEmpty: false }, /unsent draft/],
  [{ ready: false }, /session/],
] as const)("R05-AC5 검토 중 조건이 바뀌면 새 검토를 요구한다: %o", async (change, reason) => {
  const { props, user } = setup()
  props.ko = false
  const page = render(<PlanDialog {...props} />)
  await user.click(button("Review request"))
  page.rerender(<PlanDialog {...props} {...change} />)
  expect(screen.queryByRole("button", { name: "Start implementation" })).toBeNull()
  expect(screen.getByText(reason)).toBeTruthy()
  await user.click(button("Review request"))
  expect(props.onReview).toHaveBeenCalledTimes(1)
  page.rerender(<PlanDialog {...props} />)
  expect(screen.queryByRole("button", { name: "Start implementation" })).toBeNull()
  expect(props.onImplement).not.toHaveBeenCalled()
})

test("R05-AC5 검토를 나와 단계를 편집하면 저장 실패 후에도 수정한 순서와 공백을 유지한다", async () => {
  const { props, user } = setup()
  props.onEdit.mockRejectedValueOnce(new Error("internal"))
  render(<PlanDialog {...props} />)
  await user.click(button("요청 검토"))
  await user.click(button("계획으로 돌아가기"))
  const goal = screen.getByRole("textbox", { name: "목표" })
  await user.clear(goal)
  await user.type(goal, " 새 목표 ")
  await user.click(button("1단계 삭제"))
  expect(button("1단계 삭제").hasAttribute("disabled")).toBe(true)
  await user.click(button("단계 추가"))
  const added = screen.getByRole("textbox", { name: "2단계" })
  expect(document.activeElement).toBe(added)
  await user.keyboard("  ")
  await user.click(button("변경 저장"))
  expect(props.onEdit).not.toHaveBeenCalled()
  await user.type(added, "검사")
  await user.click(button("변경 저장"))
  expect(screen.getByRole("alert").textContent).not.toContain("internal")
  expect(screen.getByDisplayValue("  검사", { trim: false, collapseWhitespace: false })).toBe(added)
  await user.click(button("변경 저장"))
  expect(props.onEdit).toHaveBeenCalledTimes(2)
  expect(props.onEdit).toHaveBeenLastCalledWith(" 새 목표 ", ["표 검토", "  검사"])
  expect(props.onReview).toHaveBeenCalledTimes(1)
  expect(props.onImplement).not.toHaveBeenCalled()
})

test("R05-AC5 거절 실패 후 계획을 유지하며 수정 요청은 초안을 보내지 않는다", async () => {
  const { props, user } = setup()
  props.onReject.mockRejectedValueOnce(new Error("internal"))
  render(<PlanDialog {...props} draftEmpty={false} />)
  await user.click(button("계획 거절"))
  expect(props.onReject).toHaveBeenCalledOnce()
  expect(screen.getByRole("alert").textContent).toContain("거절")
  expect(screen.getByDisplayValue("표 검토")).toBeTruthy()
  await user.click(button("수정 요청"))
  expect(props.onRevise).toHaveBeenCalledOnce()
  expect(props.onReview).not.toHaveBeenCalled()
  expect(props.onImplement).not.toHaveBeenCalled()
})

test("R05-AC5 닫는 순간부터 검토한 요청을 구현할 수 없다", async () => {
  const { props, user } = setup()
  render(<PlanDialog {...props} />)
  await user.click(button("요청 검토"))
  await user.click(button("닫기"))
  expect(props.onClose).toHaveBeenCalledOnce()
  expect(screen.queryByRole("button", { name: "구현 시작" })).toBeNull()
  expect(props.onImplement).not.toHaveBeenCalled()
})

test("R05-AC5 검토 응답을 기다리다 닫은 뒤 도착한 결과는 승인할 수 없다", async () => {
  const { props, user } = setup()
  const review = Promise.withResolvers<{ id: string; plan: typeof plan }>()
  props.onReview.mockReturnValueOnce(review.promise)
  render(<PlanDialog {...props} />)
  await user.click(button("요청 검토"))
  await user.click(button("닫기"))
  await act(async () => review.resolve({ id: "late", plan }))
  expect(screen.queryByRole("button", { name: "구현 시작" })).toBeNull()
  expect(props.onImplement).not.toHaveBeenCalled()
})
