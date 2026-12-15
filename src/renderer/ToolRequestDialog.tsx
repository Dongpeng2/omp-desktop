import { type ReactNode, useId, useRef, useState } from "react"
import type { NoticeDisplay } from "../shared/notifications"
import { type Question, type QuestionField, validAnswer } from "../shared/question"
import type { ToolAnswer, ToolCall, ToolRequest } from "../shared/tools"
import { Presented } from "./Inbox"
import { Close, Modal } from "./Palette"
import "./tool-request.css"

function limits(field: QuestionField, ko: boolean) {
  if ("options" in field)
    return field.multiple && field.options.length > 1
      ? ko
        ? "복수 선택"
        : "Choose one or more"
      : ""
  const locale = ko ? "ko-KR" : "en-US"
  const parts: string[] = []
  if (field.kind === "number" || field.kind === "date") {
    const format = (value: number | string) =>
      typeof value === "number"
        ? value.toLocaleString(locale, { maximumSignificantDigits: 21 })
        : new Date(value).toLocaleDateString(locale, { timeZone: "UTC" })
    if (field.min !== undefined) parts.push(`${ko ? "최소" : "Min"} ${format(field.min)}`)
    if (field.max !== undefined) parts.push(`${ko ? "최대" : "Max"} ${format(field.max)}`)
    if (field.kind === "number" && typeof field.step === "number")
      parts.push(`${ko ? "간격" : "Step"} ${format(field.step)}`)
  } else {
    if (field.minLength)
      parts.push(ko ? `최소 ${field.minLength}자` : `Min ${field.minLength} characters`)
    if (field.maxLength !== undefined)
      parts.push(ko ? `최대 ${field.maxLength}자` : `Max ${field.maxLength} characters`)
  }
  return parts.join(" · ")
}

function Field({ field, ko, invalid }: { field: QuestionField; ko: boolean; invalid: boolean }) {
  const id = useId()
  const hint = limits(field, ko)
  const group = field.kind === "checkbox" || field.kind === "radio"
  const caption = (
    <span className="request-caption">
      <bdi>{field.label}</bdi>
      {field.required && (
        <span className="hint" aria-hidden={!group}>
          {ko ? "필수" : "Required"}
        </span>
      )}
    </span>
  )
  const info = (
    <span id={id} className="hint">
      {hint}
      {invalid && (
        <span className="feedback" role="alert">
          {ko ? "입력값이나 선택 항목을 확인하세요." : "Check this answer or selection."}
        </span>
      )}
    </span>
  )
  const common = {
    name: `field.${field.name}`,
    "aria-describedby": id,
    "aria-invalid": invalid,
  }
  let control: ReactNode
  if ("options" in field) {
    if (group)
      return (
        <fieldset>
          <legend>{caption}</legend>
          {info}
          {field.options.map((option) => (
            <label key={option.value} className="request-option">
              <input
                {...common}
                type={field.kind}
                value={option.value}
                defaultChecked={option.selected}
                required={field.required && (field.kind === "radio" || field.options.length === 1)}
              />
              <bdi>{option.label}</bdi>
            </label>
          ))}
        </fieldset>
      )
    const selected = field.options.filter((option) => option.selected).map((option) => option.value)
    control = (
      <select
        {...common}
        id={`${id}-input`}
        required={field.required}
        multiple={field.multiple}
        defaultValue={field.multiple ? selected : selected[0]}
      >
        {field.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    )
  } else {
    const input = {
      ...common,
      id: `${id}-input`,
      required: field.required,
      defaultValue: field.value,
      placeholder: field.placeholder,
    }
    control =
      field.kind === "textarea" ? (
        <textarea
          {...input}
          rows={field.rows ?? 3}
          minLength={field.minLength}
          maxLength={field.maxLength ?? 4096}
        />
      ) : field.kind === "number" || field.kind === "date" ? (
        <input
          {...input}
          type={field.kind}
          min={field.min}
          max={field.max}
          step={field.kind === "number" ? (field.step ?? "any") : undefined}
        />
      ) : (
        <input
          {...input}
          type={field.kind}
          minLength={field.minLength}
          maxLength={field.maxLength ?? 4096}
        />
      )
  }
  return (
    <div className="request-field">
      <label htmlFor={`${id}-input`}>{caption}</label>
      {control}
      {info}
    </div>
  )
}

export function ToolRequestDialog({
  ko,
  request,
  call,
  onAnswer,
  onHide,
  notice,
}: {
  notice?: NoticeDisplay
  ko: boolean
  request: ToolRequest
  call?: ToolCall
  onAnswer: (value: ToolAnswer) => Promise<void>
  onHide: () => void
}) {
  const form = useRef<HTMLFormElement>(null)
  const [invalid, setInvalid] = useState<string>()
  const [status, setStatus] = useState<"ready" | "sending" | "failed">("ready")
  const pending = status === "sending"
  async function answer(value: ToolAnswer) {
    if (pending) return
    setInvalid(undefined)
    setStatus("sending")
    try {
      await onAnswer(value)
    } catch {
      setStatus("failed")
    }
  }
  function submit(question: Question) {
    if (!form.current) return
    const values = new FormData(form.current)
    const data: Record<string, unknown> = {}
    for (const field of question.items) {
      if (field.kind === "description") continue
      const key = `field.${field.name}`
      const entries = values.getAll(key)
      const first = entries[0]
      if ("options" in field && field.multiple && field.options.length > 1)
        data[field.name] = entries
      else if (field.kind === "number") {
        if (first !== "") data[field.name] = Number(first)
      } else if (first !== undefined) data[field.name] = first
      const control = form.current.querySelector<HTMLInputElement>(`[name="${key}"]`)
      if (
        control?.validity.badInput ||
        !validAnswer(
          { items: [field] },
          field.name in data ? { [field.name]: data[field.name] } : {},
        )
      ) {
        setInvalid(field.name)
        control?.focus()
        return
      }
    }
    if (!validAnswer(question, data)) {
      setInvalid("")
      return
    }
    void answer(data)
  }
  let title: string
  let body: ReactNode
  let actions: ReactNode
  if (request.kind === "question") {
    const { question } = request
    title = ko ? "OMP 질문" : "Question from OMP"
    const items: ReactNode[] = []
    // 같은 설명이 반복될 수 있고 요청 안의 순서는 고정이다.
    for (const [position, item] of question.items.entries()) {
      items.push(
        item.kind === "description" ? (
          <p key={`description:${position}`}>{item.text}</p>
        ) : (
          <Field key={item.name} field={item} ko={ko} invalid={item.name === invalid} />
        ),
      )
    }
    body = (
      <form ref={form} autoComplete="off" noValidate onSubmit={(event) => event.preventDefault()}>
        <fieldset disabled={pending} className="request-body">
          {items}
        </fieldset>
      </form>
    )
    actions = (
      <>
        <button type="button" onClick={() => answer(null)}>
          {ko ? "취소" : "Cancel"}
        </button>
        <button type="button" className="primary" onClick={() => submit(question)}>
          {ko ? "답변 보내기" : "Send answer"}
        </button>
      </>
    )
  } else if (request.kind === "permission") {
    title = ko ? "OMP 도구 실행 승인" : "OMP tool permission"
    const { options } = request
    if (
      call?.id === request.call &&
      call.status === "waiting" &&
      call.ended === undefined &&
      call.input?.trim() &&
      (((call.name === "desk_read" || call.name === "desk_change") && call.target?.trim()) ||
        call.name === "desk_plan" ||
        call.name === "desk_todo") &&
      options.length === 3 &&
      options[0] === "Approve" &&
      options[1] === `Approve ${call.name} for this session` &&
      options[2] === "Deny"
    ) {
      body = (
        <div className="request-body">
          <div>
            <h2>{call.name}</h2>
            <bdi>{call.target ?? (ko ? "현재 세션" : "Current session")}</bdi>
          </div>
          <div>
            <h2>{ko ? "전체 입력" : "Full input"}</h2>
            <pre>{call.input}</pre>
          </div>
          <p>
            {ko
              ? "Approve는 한 번 허용, Deny는 거절입니다. 파일 권한은 별도입니다."
              : "Approve allows this call only. Deny rejects it. Desktop file permissions are separate."}
          </p>
          <p className="hint">
            {ko
              ? "다음 호출의 범위를 확인할 수 없어 세션 전체 승인은 사용할 수 없습니다."
              : "Session approval is unavailable because the scope of future calls is unknown."}
          </p>
        </div>
      )
      actions = options.map((option) => (
        <button
          key={option}
          type="button"
          className="secondary"
          disabled={option !== "Approve" && option !== "Deny"}
          onClick={() => {
            if (option === "Approve" || option === "Deny") void answer(option)
          }}
        >
          {option}
        </button>
      ))
    } else {
      body = (
        <p className="request-body feedback" role="alert">
          {ko
            ? "도구 요청을 확인할 수 없습니다. 닫고 대기 목록을 확인하세요."
            : "Could not verify this tool request. Close and check pending requests."}
        </p>
      )
    }
  } else if (request.kind === "read") {
    title = ko ? "Desktop 파일 읽기 확인" : "Desktop file access"
    body = (
      <div className="request-body">
        <div>
          <h2>{ko ? "읽을 파일" : "File to read"}</h2>
          <bdi>{request.path}</bdi>
        </div>
        <div>
          <h2>SHA-256</h2>
          <code>{request.hash}</code>
        </div>
        <p>
          {ko
            ? "파일 전체를 OMP에 보냅니다. 허용을 기억하면 이 연결에서 같은 파일의 내용이 바뀌지 않은 동안 다시 묻지 않습니다."
            : "OMP will receive the entire file. Remembering access skips this check only for this unchanged file on this connection."}
        </p>
      </div>
    )
    actions = (
      <>
        <button type="button" onClick={() => answer(null)}>
          {ko ? "거절" : "Deny"}
        </button>
        <button type="button" className="secondary" onClick={() => answer("Approve")}>
          {ko ? "한 번 허용" : "Allow once"}
        </button>
        <button type="button" className="secondary" onClick={() => answer("Remember")}>
          {ko ? "허용하고 기억" : "Allow and remember"}
        </button>
      </>
    )
  } else {
    const action =
      request.before === null
        ? ko
          ? "파일 만들기"
          : "Create file"
        : request.after === null
          ? ko
            ? "파일 삭제"
            : "Delete file"
          : ko
            ? "파일 덮어쓰기"
            : "Replace file"
    title = ko ? `Desktop ${action} 확인` : `Desktop: ${action}`
    body = (
      <div className="request-body">
        <bdi>{request.path}</bdi>
        <p className="request-warning">
          {ko
            ? "실제 파일에 바로 적용되며 자동으로 되돌릴 수 없습니다. 거절하면 변경하지 않습니다."
            : "This changes the file on disk with no automatic undo. Deny leaves it unchanged."}
        </p>
        {(["before", "after"] as const).map((side) => {
          const label = side === "before" ? (ko ? "변경 전" : "Before") : ko ? "변경 후" : "After"
          const content = request[side]
          return (
            <section aria-label={label} key={side}>
              <h2>{label}</h2>
              {content === null || content === "" ? (
                <p className="hint">
                  {content === null
                    ? ko
                      ? "파일 없음"
                      : "No file"
                    : ko
                      ? "빈 파일"
                      : "Empty file"}
                </p>
              ) : (
                <pre>{content}</pre>
              )}
            </section>
          )
        })}
      </div>
    )
    actions = (
      <>
        <button type="button" onClick={() => answer(null)}>
          {ko ? "거절" : "Deny"}
        </button>
        <button type="button" className="secondary" onClick={() => answer("Approve")}>
          {action}
        </button>
      </>
    )
  }
  return (
    <Modal title={title} onClose={onHide} className="tool-request">
      <header>
        <h1>{title}</h1>
        {notice && <Presented key={notice.receipt} show={notice} ko={ko} />}
        <Close ko={ko} onClose={onHide} />
      </header>
      <div className="request-scroll">{body}</div>
      {actions && (
        <footer>
          {pending && (
            <p role="status" className="hint">
              {ko ? "보내는 중…" : "Sending…"}
            </p>
          )}
          {status === "failed" && (
            <p className="feedback" role="alert">
              {ko
                ? "응답을 보내지 못했습니다. 다시 시도하세요."
                : "Could not send your response. Try again."}
            </p>
          )}
          {invalid === "" && (
            <p className="feedback" role="alert">
              {ko ? "답변을 줄여 주세요." : "Shorten your answers."}
            </p>
          )}
          <fieldset disabled={pending} className="actions">
            {actions}
          </fieldset>
        </footer>
      )}
    </Modal>
  )
}
