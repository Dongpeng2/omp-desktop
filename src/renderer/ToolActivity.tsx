import { ChevronRight } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import { type TodoPhases, todoProgress } from "../shared/todo"
import type { ToolCall, ToolState } from "../shared/tools"
import { Close, Modal } from "./Palette"
import "./tool-activity.css"

type Props = { ko: boolean; tools: ToolState; onForget: () => Promise<void> }

function ActivityDialog({
  ko,
  title,
  onClose,
  children,
}: {
  ko: boolean
  title: string
  onClose: () => void
  children: ReactNode
}) {
  return (
    <Modal className="activity-dialog" title={title} onClose={onClose}>
      <header>
        <h1>{title}</h1>
        <Close ko={ko} onClose={onClose} />
      </header>
      <div className="activity-scroll">{children}</div>
    </Modal>
  )
}

function active(call: ToolCall) {
  return call.status === "running" || call.status === "waiting"
}

function problemText(code: ErrorCode, ko: boolean) {
  switch (code) {
    case "timeout":
    case "disconnected":
      return ko
        ? "OMP 연결을 확인하고 이력을 다시 살펴보세요."
        : "Check the OMP connection and review the history."
    case "conflict":
    case "stale":
      return ko
        ? "대상이 바뀌었거나 요청이 만료되었습니다. 최신 상태를 확인하세요."
        : "The target changed or the request expired. Check the current state."
    case "invalid":
      return ko ? "도구 입력과 대상을 확인하세요." : "Check the tool input and target."
    case "denied":
      return ko
        ? "허용되지 않은 요청입니다. 대상과 권한을 확인하세요."
        : "Request denied. Check the target and permissions."
    case "unsupported":
      return ko
        ? "지원하지 않는 요청입니다. 형식과 크기를 확인하세요."
        : "Unsupported request. Check the format and size."
    case "busy":
      return ko
        ? "진행 중인 작업이 끝나면 다시 확인하세요."
        : "Check again when the current task ends."
    case "cancelled":
      return ko
        ? "요청이 취소되었습니다. 실행 기록을 확인하세요."
        : "Request cancelled. Review tool activity."
    case "notFound":
      return ko ? "대상을 찾지 못했습니다. 경로를 확인하세요." : "Target not found. Check the path."
    case "io":
      return ko
        ? "읽거나 쓰지 못했습니다. 파일과 권한을 확인하세요."
        : "Read or write failed. Check the file and permissions."
    case "profile":
      return ko
        ? "OMP 프로필을 확인한 뒤 다시 연결하세요."
        : "Check the OMP profile before reconnecting."
  }
}

function targetName(call: ToolCall, ko: boolean) {
  if (call.target) return call.target
  if (call.name === "desk_change" || call.name === "desk_read")
    return ko ? "보호된 파일" : "Protected file"
  return ko ? "현재 세션" : "Current session"
}

type SummaryProps = { call: ToolCall; ko: boolean; now: number }
function CallSummary({ call, ko, now }: SummaryProps) {
  const duration =
    call.ended !== undefined
      ? Math.max(0, call.ended - call.started) / 1000
      : active(call)
        ? Math.max(0, Math.floor((now - call.started) / 1000))
        : undefined
  const { applied } = call
  const state =
    call.name === "desk_change" && !applied && call.status === "done" ? "unverified" : call.status
  const status = {
    running: ko ? "실행 중" : "Running",
    waiting: ko ? "승인 대기" : "Awaiting approval",
    done: ko ? "완료" : "Completed",
    failed: ko ? "도구 실패" : "Tool failed",
    cancelled: ko ? "호출 취소됨" : "Call cancelled",
    unverified: ko ? "변경 미확인" : "Change unverified",
  }[state]
  return (
    <>
      <span>{call.name}</span>
      <bdi className="truncate">{targetName(call, ko)}</bdi>
      {applied && (
        <span>
          {applied.before === null
            ? ko
              ? "파일 생성됨"
              : "File created"
            : applied.after === null
              ? ko
                ? "파일 삭제됨"
                : "File deleted"
              : ko
                ? "파일 수정됨"
                : "File modified"}
        </span>
      )}
      {(!applied || state !== "done") && <span data-state={state}>{status}</span>}
      {duration !== undefined && (
        <span className="hint">
          {duration}
          {ko ? "초" : "s"}
        </span>
      )}
      <ChevronRight aria-hidden="true" />
    </>
  )
}

function CallDetails({ call, ko }: { call: ToolCall; ko: boolean }) {
  return (
    <div className="call-details">
      <bdi>{targetName(call, ko)}</bdi>
      {call.problem && (
        <p className="call-problem">
          {call.problem === "denied" &&
          !call.target &&
          (call.name === "desk_change" || call.name === "desk_read")
            ? ko
              ? "파일을 보호하기 위해 요청을 거절했습니다."
              : "Request denied to protect this file."
            : problemText(call.problem, ko)}
        </p>
      )}
      {call.applied && (
        <section>
          <h2>{ko ? "적용한 변경" : "Applied change"}</h2>
          <bdi>{call.applied.path}</bdi>
          {(["before", "after"] as const).map((side) => (
            <div key={side}>
              <span className="hint">
                {side === "before" ? (ko ? "변경 전" : "Before") : ko ? "변경 후" : "After"} ·
                SHA-256{" "}
              </span>
              <code>{call.applied?.[side] ?? (ko ? "파일 없음" : "No file")}</code>
            </div>
          ))}
        </section>
      )}
      {call.name === "ask" && (
        <p className="hint">
          {ko
            ? "질문과 답변 원문은 기록하지 않습니다."
            : "Question and answer text is omitted from tool activity."}
        </p>
      )}
      {call.name !== "ask" && call.input !== undefined && (
        <section>
          <h2>{ko ? "전체 입력" : "Full input"}</h2>
          <pre>{call.input}</pre>
        </section>
      )}
      {call.name !== "ask" && call.output !== undefined && (
        <section>
          <h2>{ko ? "결과" : "Output"}</h2>
          <pre>{call.output}</pre>
        </section>
      )}
    </div>
  )
}

function CallEntry({ initial, ...props }: SummaryProps & { initial?: boolean }) {
  const [expanded, setExpanded] = useState(!!initial)
  return (
    <li>
      <button
        type="button"
        className="call-summary"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <CallSummary {...props} />
      </button>
      {expanded && <CallDetails call={props.call} ko={props.ko} />}
    </li>
  )
}

function Calls({ ko, calls }: { ko: boolean; calls: ToolCall[] }) {
  const [open, setOpen] = useState<string>()
  const [now, setNow] = useState(Date.now)
  const current = calls.findLast(active)
  const running = !!current
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  const call =
    current ??
    calls.findLast((c) => c.status === "unverified" || c.status === "failed") ??
    calls.at(-1)
  if (!call) return null
  const selected = open && calls.find((c) => c.id === open)
  return (
    <>
      <button
        type="button"
        className="call-summary"
        aria-haspopup="dialog"
        onClick={() => setOpen(call.id)}
      >
        {calls.length > 1 && (
          <span className="hint">{ko ? `도구 ${calls.length}건` : `${calls.length} calls`}</span>
        )}
        <CallSummary ko={ko} call={call} now={now} />
      </button>
      {selected && (
        <ActivityDialog
          ko={ko}
          title={ko ? "도구 실행 기록" : "Tool activity"}
          onClose={() => setOpen(undefined)}
        >
          <ul>
            <CallEntry ko={ko} call={selected} now={now} initial />
            {calls.map(
              (item) =>
                item.id !== open && <CallEntry key={item.id} ko={ko} call={item} now={now} />,
            )}
          </ul>
        </ActivityDialog>
      )}
    </>
  )
}

function Todos({ ko, phases, title }: { ko: boolean; phases: TodoPhases; title: string }) {
  const [open, setOpen] = useState(false)
  const states = {
    pending: ko ? "대기" : "Pending",
    in_progress: ko ? "진행 중" : "In progress",
    completed: ko ? "완료" : "Completed",
    abandoned: ko ? "포기" : "Abandoned",
  }
  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span aria-live="polite">{title}</span>
        <ChevronRight aria-hidden="true" />
      </button>
      {open && (
        <ActivityDialog title={title} ko={ko} onClose={() => setOpen(false)}>
          {phases.map(({ name, tasks }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 순서대로 교체되는 읽기 전용 목록이며 단계 이름이 중복될 수 있다.
            <section className="todo-phase" aria-label={name} key={index}>
              <h2>
                <bdi>{name}</bdi>
              </h2>
              <ul>
                {tasks.map(({ status, content }, item) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 같은 내용의 항목도 구분한다.
                  <li key={item}>
                    <span className="hint" data-state={status}>
                      {states[status]}
                    </span>
                    <bdi>{content}</bdi>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </ActivityDialog>
      )}
    </>
  )
}

function ForgetReads({ ko, onForget }: Pick<Props, "ko" | "onForget">) {
  const [state, setState] = useState<"idle" | "clearing" | "failed">("idle")
  async function clear() {
    setState("clearing")
    try {
      await onForget()
      setState("idle")
    } catch {
      setState("failed")
    }
  }
  return (
    <>
      <button type="button" disabled={state === "clearing"} onClick={clear}>
        {ko ? "기억한 읽기 권한 해제" : "Clear remembered read permissions"}
      </button>
      {state === "failed" && (
        <p role="alert" className="feedback">
          {ko
            ? "읽기 권한을 해제하지 못했습니다. 다시 시도하세요."
            : "Could not clear read permissions. Try again."}
        </p>
      )}
    </>
  )
}

export function ToolActivity({ ko, tools, onForget }: Props) {
  const progress = todoProgress(tools.todos)
  let title = ko ? "할 일" : "Tasks"
  if (progress?.total)
    title += ` ${progress.completed}/${progress.total} ${ko ? "완료" : "completed"}`
  if (progress?.abandoned)
    title += ko ? ` · 포기 ${progress.abandoned}` : ` · ${progress.abandoned} abandoned`
  return (
    <>
      {tools.problem && (
        <p role="alert" className="feedback select-text">
          {tools.problem === "unsupported" ||
          tools.problem === "denied" ||
          tools.problem === "invalid"
            ? ko
              ? "질문이나 승인 요청을 안전하게 표시할 수 없어 취소했습니다. 요청 형식과 권한을 확인하세요."
              : "A form or permission request could not be displayed safely and was cancelled. Check the format and permissions."
            : problemText(tools.problem, ko)}
        </p>
      )}
      {tools.calls.length > 0 && <Calls ko={ko} calls={tools.calls} />}
      {progress && <Todos ko={ko} phases={tools.todos} title={title} />}
      {tools.remembered && <ForgetReads ko={ko} onForget={onForget} />}
    </>
  )
}
