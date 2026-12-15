import { expect, test, vi } from "vitest"
import { DesktopError } from "../ipc"
import { Plans } from "./plans"

test("R05-AC5 목표와 단계의 공백·문자를 바꾸지 않고 검토할 전문을 만든다", () => {
  const plans = new Plans(vi.fn())
  const plan = plans.replace({ goal: " 글 정리 ", steps: ["요약  추가", "‘가’ 유지 "] })
  expect(plan.text).toBe(" 글 정리 \n\n1. 요약  추가\n2. ‘가’ 유지 ")
})

const proposal = { goal: "글 정리", steps: ["요약", "본문"] }
const text = "글 정리\n\n1. 요약\n2. 본문"

test.each(["글 정리", "요약", "본문", text])(
  "R05-AC5 입력 검사에 걸린 목표·단계·전문은 공개하지 않는다: %s",
  (blocked) => {
    const plans = new Plans((value) => {
      if (value === blocked) throw new DesktopError("denied")
    })
    expect(() => plans.replace(proposal)).toThrow(new DesktopError("denied"))
  },
)

test("R05-AC5 잘못된 제안·비밀값·Todo 한도 초과는 자르거나 공개하지 않는다", () => {
  const plans = new Plans(vi.fn())
  for (const invalid of [
    { ...proposal, automatic: true },
    { ...proposal, steps: [] },
    { ...proposal, goal: "가".repeat(257) },
    { ...proposal, steps: ["가".repeat(1025)] },
    { ...proposal, goal: "token=example" },
    { ...proposal, steps: ["요약", "API_KEY=example"] },
  ]) {
    expect(() => plans.replace(invalid)).toThrow(new DesktopError("invalid"))
  }
})

const stale = new DesktopError("stale")

test("R05-AC5 검토한 전문과 대기 Todo만 한 번 확정하고 외부 수정과 격리한다", () => {
  const plans = new Plans(vi.fn())
  const input = structuredClone(proposal)
  const draft = plans.replace(input)
  const { revision } = draft
  input.steps.reverse()
  draft.steps[0] = "바뀐 단계"
  draft.text = "바뀐 전문"
  const { id, plan } = plans.review(revision)
  expect(plan).toEqual({ ...proposal, revision, text })
  plan.goal = "바뀐 목표"
  plan.steps.length = 0
  plan.text = "다른 요청"
  const accepted = plans.consume(id, revision)
  expect(accepted).toEqual({
    text,
    phases: [
      {
        name: "글 정리",
        tasks: [
          { content: "요약", status: "pending" },
          { content: "본문", status: "pending" },
        ],
      },
    ],
  })
  expect(() => plans.consume(id, revision)).toThrow(stale)
})

test.each(["글 정리", "요약", "본문", text])(
  "R05-AC5 확정 직전 검사 실패 시 기존 승인은 폐기하고 초안은 재검토할 수 있다: %s",
  (blocked) => {
    let deny = false
    const plans = new Plans((value) => {
      if (deny && value === blocked) throw new DesktopError("denied")
    })
    const { revision } = plans.replace(proposal)
    const { id } = plans.review(revision)
    deny = true
    expect(() => plans.consume(id, revision)).toThrow(new DesktopError("denied"))
    deny = false
    expect(() => plans.consume(id, revision)).toThrow(stale)
    const retry = plans.review(revision)
    expect(plans.consume(retry.id, revision).text).toBe(text)
  },
)

test.each(["교체", "재검토"])("R05-AC5 %s가 거부돼도 이전 검토 권한은 만료된다", (action) => {
  let blocked = false
  const plans = new Plans((value) => {
    if (blocked && value === text) throw new DesktopError("denied")
  })
  const { revision } = plans.replace(proposal)
  const { id } = plans.review(revision)
  blocked = true
  if (action === "교체") {
    expect(() => plans.replace({ ...proposal, steps: [] })).toThrow(new DesktopError("invalid"))
  } else {
    expect(() => plans.review(revision)).toThrow(new DesktopError("denied"))
  }
  blocked = false
  expect(() => plans.consume(id, revision)).toThrow(stale)
})

test("R05-AC5 편집 뒤 이전 리비전의 수정·검토·승인은 최신 안에 적용되지 않는다", () => {
  const plans = new Plans(vi.fn())
  const first = plans.replace(proposal)
  const previous = plans.review(first.revision)
  const edited = plans.edit(first.revision, { goal: "글 정리", steps: ["제목 수정"] })
  expect(edited.text).toBe("글 정리\n\n1. 제목 수정")
  expect(() => plans.edit(first.revision, proposal)).toThrow(stale)
  expect(() => plans.review(first.revision)).toThrow(stale)
  expect(() => plans.consume(previous.id, edited.revision)).toThrow(stale)
  const current = plans.review(edited.revision)
  expect(() => plans.consume(current.id, first.revision)).toThrow(stale)
  const latest = plans.review(edited.revision)
  expect(() => plans.consume(current.id, edited.revision)).toThrow(stale)
  expect(plans.consume(latest.id, edited.revision).text).toBe("글 정리\n\n1. 제목 수정")
})

test("R05-AC5 취소는 검토만, 초기화는 초안도 폐기하고 동일한 재제안과 구분한다", () => {
  const plans = new Plans(vi.fn())
  const { revision } = plans.replace(proposal)
  const cancelled = plans.review(revision)
  plans.cancel()
  expect(() => plans.consume(cancelled.id, revision)).toThrow(stale)
  const reopened = plans.review(revision)
  expect(reopened.plan.text).toBe(text)
  plans.clear()
  expect(() => plans.review(revision)).toThrow(stale)
  const next = plans.replace(proposal)
  expect(() => plans.edit(revision, proposal)).toThrow(stale)
  expect(() => plans.consume(reopened.id, next.revision)).toThrow(stale)
})
