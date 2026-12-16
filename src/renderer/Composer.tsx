import { ArrowUp, ShieldCheck, Square } from "lucide-react"
import { memo, type ReactNode, useId, useState } from "react"
import type { ChatState, Delivery, ModelChoice, Options } from "../shared/chat"
import type { ApprovalMode } from "../shared/runtime"
import type { ToolState } from "../shared/tools"
import type { RenderPalette } from "./Palette"
import { PermissionOptions } from "./ProjectControls"
import "./composer.css"

type Props = {
  ko: boolean
  body: string
  onBody: (text: string) => void
  onComposition?: (active: boolean) => void
  options?: Options
  chat: ChatState
  pending: boolean
  locked?: boolean
  connected: boolean
  mode: ApprovalMode
  onChoose: (model: ModelChoice, thinking?: string) => void
  onPermission: (mode: ApprovalMode) => void
  onTools?: (mode: ToolState["mode"] | null) => void
  activity?: ReactNode
  palette?: RenderPalette
  onSend: (kind: Delivery) => void
  onStop: () => void
  onRemove: (id: string) => void
  onResolve: (id: string, action: "take" | "discard") => void
  onRetry: () => void
}

function modelName(model: ModelChoice) {
  return `${model.provider}/${model.id}`
}

const Models = memo(function Models({ models }: { models: Options["models"] }) {
  return models.map((item, i) => (
    <option key={modelName(item)} value={i}>
      {modelName(item)}
    </option>
  ))
})

function warningText(code: ChatState["warning"], ko: boolean) {
  switch (code) {
    case "profile":
      return ko
        ? "OMP 프로필과 환경 설정을 확인한 뒤 다시 연결하세요."
        : "Check the OMP profile and environment before reconnecting."
    case "timeout":
    case "disconnected":
      return ko
        ? "연결을 확인할 수 없습니다. 다시 연결한 뒤 이력을 확인하세요."
        : "Connection unverified. Reconnect and check the history."
    case "denied":
      return ko ? "프로젝트의 신뢰와 권한을 확인하세요." : "Check project trust and permissions."
    case "busy":
      return ko ? "작업이 끝난 뒤 다시 확인하세요." : "Retry when the task ends."
    case "io":
      return ko
        ? "저장 상태를 확인하지 못했습니다. 저장 공간과 권한을 확인하세요."
        : "Storage unverified. Check disk space and permissions."
    case "stale":
    case "conflict":
      return ko
        ? "세션이나 설정이 변경되었습니다. 이력과 모델을 다시 확인하세요."
        : "Session or settings changed. Recheck history and model."
    case "unsupported":
      return ko
        ? "지원되지 않는 설정이나 입력입니다. 모델, 추론 수준과 대화의 첨부를 확인하세요."
        : "Unsupported settings or input. Check model, reasoning level and chat attachments."
    case "invalid":
      return ko ? "입력과 모델 설정을 확인하세요." : "Check the input and model settings."
    case "notFound":
      return ko
        ? "원래 세션과 작업 경로를 확인하세요."
        : "Check the original session and working path."
    case "cancelled":
      return ko
        ? "요청이 취소되었습니다. 상태를 다시 확인하세요."
        : "Request cancelled. Recheck the session."
    case undefined:
      return ko
        ? "전송 전 모델과 연결 상태를 다시 확인하세요."
        : "Recheck the model and connection before sending."
  }
}

function delivery(kind: Delivery, ko: boolean) {
  switch (kind) {
    case "prompt":
      return ko ? "요청" : "Message"
    case "followUp":
      return ko ? "후속 요청" : "Follow-up"
    case "steer":
      return ko ? "추가 지시" : "Steer"
  }
}

export function Composer({
  ko,
  body,
  onBody,
  onComposition,
  onSend,
  pending,
  connected,
  options,
  mode,
  onChoose,
  onPermission,
  onTools,
  activity,
  palette,
  chat,
  onStop,
  onRetry,
  onResolve,
  onRemove,
  locked: readOnly,
}: Props) {
  const send = ko ? "전송" : "Send"
  const [composing, setComposing] = useState(false)
  const hint = useId()
  const alert = useId()
  const { phase, queue, held } = chat
  const running = phase === "running"
  const active = running || phase === "starting" || phase === "stopping" || queue.length > 0
  const stop = ko ? "중단" : "Stop"
  const warning = chat.warning ?? (!connected ? "disconnected" : undefined)
  const checking = pending && !options && !warning && phase === "idle"
  const review = !checking && (!!warning || !options?.models.length || phase === "unknown")
  const blocked = pending || readOnly || review
  const locked = blocked || active
  const canRecover = connected && !pending && !readOnly && !active
  const reason = {
    unknown: ko ? "전달 미확인" : "Delivery unknown",
    removed: ko ? "대기에서 제거됨" : "Removed from queue",
    returned: ko ? "회수됨" : "Returned",
    rejected: ko ? "거절됨" : "Rejected",
  }
  const status = {
    idle: "",
    starting: ko ? "요청 시작 중" : "Starting request",
    running: ko ? "실행 중" : "Running",
    stopping: ko ? "중단 요청 중" : "Stopping",
    completed: ko ? "완료" : "Completed",
    aborted: ko ? "중단됨" : "Stopped",
    error: ko ? "작업 실패 · 이력을 확인하세요." : "Task failed. Check the history.",
    unknown: ko ? "결과 미확인" : "Outcome unknown",
  }[phase]
  const current =
    options?.models.findIndex(
      (m) => m.provider === options.model.provider && m.id === options.model.id,
    ) ?? -1
  const reasoning = options?.models[current]?.reasoning
  const needsLevel =
    reasoning &&
    options &&
    options.levels.length > 0 &&
    !options.levels.includes(options.thinking ?? "")
  const ready =
    !blocked && (!active || running) && options?.confirmed && current >= 0 && !needsLevel
  const confirmModel =
    options && !options.confirmed && current >= 0 && !needsLevel
      ? () => onChoose(options.model, options.thinking)
      : undefined
  const canSend = ready && !composing && /\S/.test(body)
  return (
    <div className="composer">
      {palette?.(!locked && options ? { options, choose: onChoose, confirmModel } : undefined)}
      <div className="composer-extras">
        {activity}
        {review && (
          <div className="actions">
            <p role="alert" className="feedback select-text" id={alert}>
              {phase === "unknown" && !warning
                ? ko
                  ? "이력과 보관된 입력을 대조하세요. 자동으로 다시 보내지 않습니다."
                  : "Check the history against saved inputs. Nothing is resent automatically."
                : warningText(warning, ko)}
            </p>
            <button type="button" disabled={pending} onClick={onRetry}>
              {ko ? "다시 확인" : "Retry"}
            </button>
          </div>
        )}
        {!review && options && (!options.confirmed || current < 0 || needsLevel) && (
          <div className="actions hint">
            {needsLevel
              ? ko
                ? "지원하는 추론 수준을 선택하세요."
                : "Choose a supported reasoning level."
              : ko
                ? "전송할 모델을 확인하세요."
                : "Confirm the model before sending."}
            {confirmModel && (
              <button type="button" className="secondary" disabled={locked} onClick={confirmModel}>
                {ko ? "이 모델 사용" : "Use this model"}
              </button>
            )}
          </div>
        )}
        {queue.length > 0 && (
          <div className="composer-list">
            <ol aria-label={ko ? "대기열" : "Queue"}>
              {queue.map((item) => (
                <li key={item.id}>
                  <span className="hint">{delivery(item.kind, ko)}</span>
                  <bdi id={item.id}>{item.body}</bdi>
                  {item.removable ? (
                    <button
                      type="button"
                      aria-describedby={item.id}
                      disabled={blocked || !running}
                      onClick={() => onRemove(item.id)}
                    >
                      {ko ? "대기에서 제거" : "Remove from queue"}
                    </button>
                  ) : (
                    <span className="hint">{ko ? "제거 불가" : "Cannot remove"}</span>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}
        {held.length > 0 && (
          <div className="composer-list">
            <p className="hint">
              {active
                ? ko
                  ? "작업이 끝난 뒤 보관된 입력을 처리하세요."
                  : "Review saved inputs when the task ends."
                : body
                  ? ko
                    ? "입력창을 비운 뒤 가져오세요."
                    : "Clear the message field to move a saved input."
                  : ko
                    ? "보관된 입력"
                    : "Saved inputs"}
            </p>
            <ol aria-label={ko ? "보관된 입력" : "Saved inputs"}>
              {held.map((item) => (
                <li key={item.id}>
                  <span className="hint">
                    {delivery(item.kind, ko)} · {reason[item.reason]}
                  </span>
                  <bdi id={item.id}>{item.body}</bdi>
                  <div className="actions">
                    <button
                      type="button"
                      aria-describedby={item.id}
                      disabled={!canRecover || !!body}
                      onClick={() => onResolve(item.id, "take")}
                    >
                      {ko ? "입력창으로 가져오기" : "Move to input"}
                    </button>
                    <button
                      type="button"
                      aria-describedby={item.id}
                      disabled={!canRecover}
                      onClick={() => onResolve(item.id, "discard")}
                    >
                      {ko ? "폐기" : "Discard"}
                    </button>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>
      <div className="composer-input">
        <textarea
          rows={1}
          aria-label={ko ? "메시지" : "Message"}
          aria-describedby={review ? `${alert} ${hint}` : hint}
          readOnly={readOnly}
          value={body}
          onChange={(e) => onBody(e.currentTarget.value)}
          onCompositionStart={() => {
            onComposition?.(true)
            setComposing(true)
          }}
          onCompositionEnd={() => {
            onComposition?.(false)
            setComposing(false)
          }}
          onKeyDown={(e) => {
            if (
              e.key !== "Enter" ||
              e.shiftKey ||
              e.ctrlKey ||
              e.metaKey ||
              e.altKey ||
              composing ||
              e.nativeEvent.isComposing ||
              e.keyCode === 229
            )
              return
            e.preventDefault()
            if (canSend && !e.repeat) onSend(running ? "followUp" : "prompt")
          }}
          placeholder={
            running
              ? ko
                ? "추가로 요청할 내용을 입력하세요"
                : "Add to this task"
              : ko
                ? "요청할 내용을 입력하세요"
                : "Write a message"
          }
        />
        <div className="actions composer-toolbar">
          <div className="composer-pickers">
            {options && (
              <>
                <select
                  aria-label={ko ? "모델" : "Model"}
                  title={modelName(options.model)}
                  className="composer-model"
                  disabled={locked || !options.models.length}
                  value={current}
                  onChange={(e) => {
                    const choice = options.models[Number(e.currentTarget.value)]
                    if (choice) onChoose({ provider: choice.provider, id: choice.id })
                  }}
                >
                  {current < 0 && (
                    <option value={-1} disabled>
                      {modelName(options.model)}
                    </option>
                  )}
                  <Models models={options.models} />
                </select>
                {reasoning && (options.thinking || options.levels.length > 0) && (
                  <select
                    aria-label={ko ? "추론 수준" : "Reasoning level"}
                    title={options.thinking}
                    disabled={locked || !options.levels.length}
                    value={options.thinking ?? ""}
                    onChange={(e) => onChoose(options.model, e.currentTarget.value)}
                  >
                    {(needsLevel || !options.levels.length) && (
                      <option disabled value={options.thinking ?? ""}>
                        {options.thinking ?? (ko ? "추론 수준" : "Reasoning level")}
                      </option>
                    )}
                    {options.levels.map((level) => (
                      <option key={level}>{level}</option>
                    ))}
                  </select>
                )}
              </>
            )}
            {onTools && (
              <select
                aria-label={ko ? "도구 모드" : "Tool mode"}
                value={chat.tools?.mode ?? "off"}
                disabled={locked || composing || held.length > 0 || chat.tools?.mode === "plan"}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  onTools(value === "plan" || value === "implement" ? value : null)
                }}
              >
                <option value="off">{ko ? "대화만" : "Chat only"}</option>
                <option value="plan">{ko ? "계획" : "Plan"}</option>
                <option value="implement">{ko ? "구현" : "Implement"}</option>
              </select>
            )}
            <label className="flex min-w-0 items-center gap-1">
              <ShieldCheck />
              <select
                aria-label={ko ? "프로젝트 권한" : "Project permissions"}
                disabled={locked}
                value={mode}
                onChange={(e) => onPermission(e.currentTarget.value as ApprovalMode)}
              >
                <PermissionOptions ko={ko} />
              </select>
            </label>
          </div>
          {running && (
            <div className="actions">
              <button
                type="button"
                disabled={!canSend}
                aria-describedby={hint}
                onClick={() => onSend("steer")}
              >
                {delivery("steer", ko)}
              </button>
              <button
                type="button"
                disabled={!canSend}
                aria-describedby={hint}
                onClick={() => onSend("followUp")}
              >
                {delivery("followUp", ko)}
              </button>
            </div>
          )}
        </div>
        {active ? (
          <button
            type="button"
            className="primary"
            title={stop}
            aria-label={stop}
            disabled={pending || !connected || phase !== "running"}
            onClick={onStop}
          >
            <Square fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            title={send}
            aria-label={send}
            disabled={!canSend}
            onClick={() => onSend("prompt")}
          >
            <ArrowUp />
          </button>
        )}
      </div>
      <div className="actions hint composer-hint" id={hint}>
        <span role="status" data-state={phase}>
          {checking
            ? ko
              ? "연결과 모델 확인 중…"
              : "Checking connection and model…"
            : pending && (phase === "idle" || phase === "running")
              ? ko
                ? "처리 중"
                : "Working"
              : status}
        </span>
        <span>
          {ko
            ? "대화 이력·작업 경로도 전송될 수 있습니다. 통신 오류 시 같은 모델로 최대 6회 시도합니다."
            : "Chat history and the folder path may be sent. Up to 6 attempts with the same model on network errors."}
        </span>
        {ready && (
          <span className="ml-auto">
            Enter · {running ? delivery("followUp", ko) : send}　Shift+Enter ·{" "}
            {ko ? "줄바꿈" : "New line"}
          </span>
        )}
        {running && (
          <span>
            {ko
              ? "OMP는 충돌 시 현재 작업의 추가 지시를 우선하라고 모델에 알립니다. 후속 요청은 작업 뒤에 보냅니다. 종료와 겹치면 둘 중 어느 요청이든 즉시 시작될 수 있습니다."
              : "OMP tells the model to prioritize steering over conflicting instructions. Follow-ups wait until the task ends. If it ends now, either may start immediately."}
          </span>
        )}
      </div>
    </div>
  )
}
