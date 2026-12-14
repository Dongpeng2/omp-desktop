import { Minus, Plus } from "lucide-react"
import { useId, useRef, useState } from "react"
import type { Plan } from "../shared/tools"
import { Close, Modal } from "./Palette"
import "./plan-dialog.css"

type Review = { id: string; plan: Plan }

type Props = {
  ko: boolean
  plan: Plan
  ready: boolean
  draftEmpty: boolean
  onEdit: (goal: string, steps: string[]) => Promise<void>
  onReject: () => Promise<void>
  onReview: () => Promise<Review>
  onImplement: (id: string, revision: number) => Promise<void>
  onClose: () => void
  onRevise: () => void
}

function matches(plan: Plan, goal: string, steps: string[]) {
  return (
    plan.goal === goal &&
    plan.steps.length === steps.length &&
    steps.every((step, index) => plan.steps[index] === step)
  )
}

function invalid(value: string, limit: number) {
  return !value.trim() || value.length > limit || /\p{Cc}/u.test(value)
}

function focusRequest(node: HTMLElement | null) {
  node?.focus()
}

export function PlanDialog({
  ko,
  plan,
  ready,
  draftEmpty,
  onEdit,
  onReview,
  onImplement,
  onClose,
  onRevise,
  onReject,
}: Props) {
  const [goal, setGoal] = useState(plan.goal)
  const [steps, setSteps] = useState(plan.steps)
  const focusStep = useRef<number | null>(null)
  const issue = useId()
  const dirty = !matches(plan, goal, steps)
  const invalidGoal = invalid(goal, 256)
  const invalidStep = steps.some((step) => invalid(step, 1024))
  const [binding, setReview] = useState<Review | "pending">()
  const review = binding === "pending" ? undefined : binding
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  if (binding && (!draftEmpty || (review && !ready))) setReview(undefined)
  else if (
    review &&
    (review.plan.revision !== plan.revision ||
      review.plan.text !== plan.text ||
      dirty ||
      !matches(review.plan, goal, steps))
  ) {
    setReview(undefined)
    setError(ko ? "계획이 변경되었습니다. 다시 검토하세요." : "The plan changed. Review it again.")
  }
  const title = review
    ? ko
      ? "구현 요청 검토"
      : "Review implementation request"
    : ko
      ? "계획안"
      : "Proposed plan"

  async function run(action: () => Promise<void>, failure: string) {
    setBusy(true)
    setError("")
    try {
      await action()
    } catch {
      setError(failure)
      setReview(undefined)
    } finally {
      setBusy(false)
    }
  }

  function changeSteps(next: string[], focus?: number) {
    focusStep.current = focus ?? null
    setError("")
    setSteps(next)
  }

  async function requestReview() {
    setReview("pending")
    const result = await onReview()
    setReview((current) => (current === "pending" ? result : undefined))
  }

  function close() {
    setReview(undefined)
    onClose()
  }

  function implement(bound: Review) {
    setReview(undefined)
    void run(
      () => onImplement(bound.id, bound.plan.revision),
      ko
        ? "구현 요청을 확인할 수 없습니다. 대화 이력을 확인하세요."
        : "Request not confirmed. Check the conversation history.",
    )
  }
  return (
    <Modal title={title} onClose={close} className="plan-dialog">
      <header>
        <h1>{title}</h1>
        <Close ko={ko} onClose={close} />
      </header>
      {review ? (
        <section
          className="plan-request"
          aria-label={ko ? "보낼 요청" : "Request to send"}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: 긴 요청을 키보드로 스크롤하며 읽도록 한다.
          tabIndex={0}
          ref={focusRequest}
        >
          {review.plan.text}
        </section>
      ) : (
        <div className="plan-editor">
          <label>
            {ko ? "목표" : "Goal"}
            <textarea
              rows={1}
              required
              disabled={busy}
              value={goal}
              aria-invalid={invalidGoal}
              aria-describedby={invalidGoal ? issue : undefined}
              onChange={(event) => {
                setError("")
                setGoal(event.currentTarget.value)
              }}
            />
          </label>
          <h2>{ko ? "단계" : "Steps"}</h2>
          <ol>
            {steps.map((step, index) => {
              const number = index + 1
              const label = ko ? `${number}단계` : `Step ${number}`
              const remove = ko ? `${label} 삭제` : `Remove step ${number}`
              const bad = invalid(step, 1024)
              return (
                <li key={label}>
                  <span aria-hidden="true">{number}.</span>
                  <textarea
                    aria-label={label}
                    aria-invalid={bad}
                    aria-describedby={bad ? issue : undefined}
                    rows={1}
                    required
                    disabled={busy}
                    value={step}
                    ref={(node) => {
                      if (node && focusStep.current === index) {
                        focusStep.current = null
                        node.focus()
                      }
                    }}
                    onChange={(event) => changeSteps(steps.with(index, event.currentTarget.value))}
                  />
                  <button
                    type="button"
                    className="icon-button"
                    title={remove}
                    aria-label={remove}
                    disabled={busy || steps.length === 1}
                    onClick={() =>
                      changeSteps(steps.toSpliced(index, 1), Math.min(index, steps.length - 2))
                    }
                  >
                    <Minus aria-hidden="true" />
                  </button>
                </li>
              )
            })}
          </ol>
          <button
            type="button"
            disabled={busy || steps.length === 64}
            onClick={() => changeSteps([...steps, ""], steps.length)}
          >
            <Plus aria-hidden="true" />
            {steps.length === 64
              ? ko
                ? "최대 64단계"
                : "64 steps maximum"
              : ko
                ? "단계 추가"
                : "Add step"}
          </button>
        </div>
      )}
      <footer>
        {error && (
          <p role="alert" className="feedback">
            {error}
          </p>
        )}
        {busy && (
          <p className="hint" role="status">
            {ko ? "처리 중…" : "Working…"}
          </p>
        )}
        {(invalidGoal || invalidStep) && (
          <p className="feedback" id={issue} role="alert">
            {ko
              ? "목표는 256자, 각 단계는 1,024자 이내로 한 줄씩 입력하세요."
              : "Enter one line per field: up to 256 characters for the goal and 1,024 per step."}
          </p>
        )}
        {!busy && !dirty && !draftEmpty && (
          <p className="hint" role="status">
            {ko
              ? "보내지 않은 초안이 있습니다. 구현을 요청하려면 먼저 입력창을 비우세요."
              : "You have an unsent draft. Clear the message box before requesting implementation."}
          </p>
        )}
        {!busy && !ready && (
          <p className="hint" role="status">
            {ko ? "세션이 준비된 뒤 다시 시도하세요." : "Try again when the session is ready."}
          </p>
        )}
        {review && (
          <p className="hint">
            {ko
              ? "구현 도구로 전환하고 이 단계로 Todo를 교체한 뒤 위 요청을 보냅니다. 파일 권한은 그대로 유지됩니다."
              : "Switches to implementation tools, replaces the Todo list with these steps and sends the request above. File permissions stay the same."}
          </p>
        )}
        <div className="actions">
          {review ? (
            <>
              <button type="button" onClick={() => setReview(undefined)}>
                {ko ? "계획으로 돌아가기" : "Back to plan"}
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !ready || !draftEmpty}
                onClick={(event) => {
                  if (event.detail < 2) implement(review)
                }}
              >
                {ko ? "구현 시작" : "Start implementation"}
              </button>
            </>
          ) : dirty ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setGoal(plan.goal)
                  changeSteps(plan.steps)
                }}
              >
                {ko ? "수정 취소" : "Discard edits"}
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !ready || invalidGoal || invalidStep}
                onClick={() =>
                  run(
                    () => onEdit(goal, steps),
                    ko
                      ? "저장하지 못했습니다. 목표와 단계를 확인한 뒤 다시 시도하세요."
                      : "Could not save. Check the goal and steps and try again.",
                  )
                }
              >
                {ko ? "변경 저장" : "Save changes"}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="plan-reject"
                disabled={busy || !ready}
                onClick={() =>
                  run(
                    onReject,
                    ko
                      ? "계획을 거절하지 못했습니다. 다시 시도하세요."
                      : "Could not reject the plan. Try again.",
                  )
                }
              >
                {ko ? "계획 거절" : "Reject plan"}
              </button>
              <button type="button" disabled={busy || !ready} onClick={onRevise}>
                {ko ? "수정 요청" : "Request changes"}
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !ready || !draftEmpty}
                onClick={() =>
                  run(
                    requestReview,
                    ko
                      ? "검토할 수 없습니다. 계획을 다시 여세요."
                      : "Could not review. Reopen the plan.",
                  )
                }
              >
                {ko ? "요청 검토" : "Review request"}
              </button>
            </>
          )}
        </div>
      </footer>
    </Modal>
  )
}
