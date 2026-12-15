import { ArrowLeft, Bell, ChevronLeft, ChevronRight } from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import type { InboxPage, NoticeDisplay } from "../shared/notifications"
import { Close, Modal } from "./Palette"
import { explanations, failure, value } from "./useSessions"
import "./inbox.css"

const Timeline = lazy(() => import("./Timeline").then(({ Timeline }) => ({ default: Timeline })))
const name = (ko: boolean) => (ko ? "알림함" : "Notifications")
export function useInbox(enabled: boolean) {
  const [page, setPage] = useState<InboxPage>()
  const [error, setError] = useState<ErrorCode>()
  const [cursors, setCursors] = useState<string[]>([])
  const cursor = cursors.at(-1)
  const latest = useRef(0)
  const refresh = useCallback(() => {
    if (!enabled) return
    const sequence = ++latest.current
    void value(window.desktop.notifications.list({ cursor })).then(
      (data) => {
        if (sequence !== latest.current) return
        setPage(data)
        setError(undefined)
      },
      (reason) => {
        if (sequence === latest.current) setError(failure(reason))
      },
    )
  }, [enabled, cursor])
  useEffect(() => {
    if (!enabled) return
    const detach = window.desktop.notifications.onChanged(refresh)
    refresh()
    return () => {
      latest.current++
      detach()
    }
  }, [enabled, refresh])
  function go(to: "start" | "older" | "newer") {
    const next = page?.nextCursor
    if ((to === "older" && !next) || (to !== "older" && !cursor)) return
    setPage(undefined)
    setError(undefined)
    setCursors(
      to === "start" ? [] : to === "older" && next ? [...cursors, next] : cursors.slice(0, -1),
    )
  }
  return { page, error, refresh, cursor, go }
}

type Inbox = ReturnType<typeof useInbox>
export function InboxButton({
  ko,
  count,
  compact,
  onClick,
}: {
  ko: boolean
  count: number
  compact: boolean
  onClick: () => void
}) {
  const label = name(ko) + (count ? (ko ? ` · 읽지 않음 ${count}개` : ` · ${count} unread`) : "")
  return (
    <button
      type="button"
      className={compact ? "icon-button" : undefined}
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      <span className="inbox-bell" data-unread={count > 0 || undefined}>
        <Bell aria-hidden="true" />
      </span>
      {!compact && name(ko)}
      {!compact && count > 0 && (
        <span aria-hidden="true" className="inbox-count">
          {count}
        </span>
      )}
    </button>
  )
}

// An event is not read just because the IPC operation succeeded. Wait for the visible dialog to paint.
export function Presented({ show, ko }: { show: NoticeDisplay; ko: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [warning, setWarning] = useState(false)
  useEffect(() => {
    let frame: number | undefined,
      sent = false
    function check() {
      if (
        sent ||
        document.visibilityState !== "visible" ||
        !document.hasFocus() ||
        !ref.current?.closest("dialog[open]")?.contains(document.activeElement)
      )
        return
      sent = true
      void value(window.desktop.notifications.seen({ id: show.id, receipt: show.receipt })).catch(
        () => setWarning(true),
      )
    }
    function paint() {
      if (!sent) {
        cancelAnimationFrame(frame ?? 0)
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(check)
        })
      }
    }
    paint()
    window.addEventListener("focus", paint)
    document.addEventListener("visibilitychange", paint)
    document.addEventListener("focusin", paint)
    return () => {
      cancelAnimationFrame(frame ?? 0)
      window.removeEventListener("focus", paint)
      document.removeEventListener("visibilitychange", paint)
      document.removeEventListener("focusin", paint)
    }
  }, [show])
  return (
    <span ref={ref} hidden={!warning} role="status">
      {warning ? (ko ? "읽음으로 표시하지 못했습니다." : "Could not mark as read.") : ""}
    </span>
  )
}
function Outcome({ ko, show }: { ko: boolean; show: NoticeDisplay }) {
  const status = {
    archived: ko ? "보관된 세션입니다." : "This session is archived.",
    deleted: ko ? "삭제된 세션을 찾을 수 없습니다." : "This session was deleted.",
    missing: ko ? "세션을 찾을 수 없습니다." : "Session not found.",
    retired: ko
      ? "원래 작업 폴더를 찾을 수 없습니다."
      : "The original workspace is no longer available.",
    untrusted: ko ? "신뢰하지 않는 프로젝트입니다." : "The project is no longer trusted.",
    handled: ko ? "이미 처리했거나 만료된 요청입니다." : "This request was handled or has expired.",
    error: ko
      ? "작업을 마치지 못했습니다. 세션에서 오류를 확인하세요."
      : "The task failed. Check the error in the session.",
    unconfirmed: ko
      ? "이 작업의 원래 답변을 확인할 수 없습니다."
      : "The original reply could not be verified.",
    request: "",
    result: "",
  }[show.status]
  return (
    <Suspense fallback={<p role="status">{ko ? "답변을 여는 중…" : "Opening reply…"}</p>}>
      {show.messages ? (
        <Timeline sessionId={show.id} ko={ko} messages={show.messages} />
      ) : (
        <p role="status">{status}</p>
      )}
      <Presented show={show} ko={ko} />
    </Suspense>
  )
}
export function InboxDialog({
  ko,
  inbox,
  show,
  onClose,
  onBack,
  open,
  pending,
  problem,
}: {
  ko: boolean
  inbox: Inbox
  show?: NoticeDisplay
  onClose: () => void
  onBack: () => void
  open: (id: string) => void
  pending: boolean
  problem?: ErrorCode
}) {
  const { page, cursor, go, error, refresh } = inbox
  const kind = ko
    ? { approval: "승인 요청", question: "질문", completed: "작업 완료", error: "작업 오류" }
    : {
        approval: "Approval requested",
        question: "Question",
        completed: "Task completed",
        error: "Task failed",
      }
  const title = name(ko)
  const back = ko ? "알림 목록" : "All notifications"
  const earlier = ko ? "이전 알림" : "Older notifications",
    later = ko ? "최근 알림" : "Newer notifications"
  const reason = problem ?? error
  const time = new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
  return (
    <Modal key={show?.receipt ?? "list"} title={title} className="inbox" onClose={onClose}>
      <header className="actions">
        {show && (
          <button
            className="icon-button"
            type="button"
            title={back}
            aria-label={back}
            onClick={onBack}
          >
            <ArrowLeft />
          </button>
        )}
        <h2>{title}</h2>
        {!show && (cursor || page?.nextCursor) && (
          <>
            <button
              type="button"
              className="icon-button"
              disabled={!cursor || pending}
              title={later}
              aria-label={later}
              onClick={() => go("newer")}
            >
              <ChevronLeft />
            </button>
            <button
              type="button"
              className="icon-button"
              disabled={!page?.nextCursor || pending}
              title={earlier}
              aria-label={earlier}
              onClick={() => go("older")}
            >
              <ChevronRight />
            </button>
          </>
        )}
        <Close ko={ko} onClose={onClose} />
      </header>
      {show ? (
        <Outcome ko={ko} show={show} />
      ) : (
        <div className="inbox-rows" aria-busy={pending}>
          {reason && (
            <p role="alert">
              {explanations[reason][ko ? 0 : 1]}
              {error && (
                <button type="button" onClick={refresh}>
                  {ko ? "다시 시도" : "Try again"}
                </button>
              )}
            </p>
          )}
          {pending ? (
            <p role="status">{ko ? "작업을 여는 중…" : "Opening task…"}</p>
          ) : !page && !error ? (
            <p role="status">{ko ? "알림을 불러오는 중…" : "Loading notifications…"}</p>
          ) : (
            page &&
            !page.items.length && (
              <p className="hint">{ko ? "알림이 없습니다." : "No notifications."}</p>
            )
          )}
          {page?.items.map((item) => {
            const session =
              item.title === null
                ? ko
                  ? "사용할 수 없는 세션"
                  : "Unavailable session"
                : item.title || (ko ? "새 세션" : "New session")
            const label = `${kind[item.kind]} · ${session} · ${item.project} · ${item.sessionId.slice(0, 8)}`
            return (
              <button
                key={item.id}
                type="button"
                disabled={pending}
                data-unread={item.readAt === null || undefined}
                onClick={() => open(item.id)}
                title={label}
              >
                <span className="truncate">
                  <strong>{kind[item.kind]}</strong> · <bdi>{session}</bdi>
                </span>
                <time dateTime={new Date(item.createdAt).toISOString()}>
                  {time.format(item.createdAt)}
                </time>
                <span className="truncate">
                  <bdi>{item.project}</bdi> · {item.sessionId.slice(0, 8)}
                  {item.readAt === null && (
                    <span className="sr-only">{ko ? " 읽지 않음" : " Unread"}</span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </Modal>
  )
}
