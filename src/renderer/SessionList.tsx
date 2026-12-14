import {
  Circle,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CircleStop,
  Ellipsis,
  LoaderCircle,
  MessageCircleQuestionMark,
  Pin,
  ShieldQuestionMark,
} from "lucide-react"
import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react"
import type { Edit, Session } from "../shared/session"
import "./session-list.css"

const status = {
  idle: [Circle, "대기 중", "Idle", "muted"],
  running: [LoaderCircle, "실행 중", "Running", "accent"],
  approval: [ShieldQuestionMark, "승인 대기", "Awaiting approval", "warning"],
  question: [MessageCircleQuestionMark, "답변 대기", "Awaiting answer", "warning"],
  completed: [CircleCheck, "완료", "Completed", "success"],
  aborted: [CircleStop, "중단", "Stopped", "muted"],
  error: [CircleAlert, "오류", "Error", "error"],
  unknown: [CircleHelp, "상태 확인 불가", "Unknown status", "muted"],
} as const

type Props = {
  ko: boolean
  items: Session[]
  selectedId?: string | undefined
  pending: boolean
  open: (session: Session) => void
  edit: (request: Edit) => void
}

export function sessionTitle(item: Session, ko: boolean): string {
  return item.title || (ko ? "새 세션" : "New session")
}

export function SessionList({ items, ...props }: Props) {
  const { pinned, active, archived, deleted } = Object.groupBy(items, (item) =>
    item.folder === "active" && item.pinned ? "pinned" : item.folder,
  )
  function group(rows: Session[] | undefined, label: string) {
    return (
      rows && (
        <ul aria-label={label}>
          {rows.map((item) => (
            <SessionRow key={`${item.sessionId}:${item.revision}`} item={item} {...props} />
          ))}
        </ul>
      )
    )
  }
  return (
    <>
      {group(pinned, props.ko ? "고정" : "Pinned")}
      {group(active, props.ko ? "세션" : "Sessions")}
      {group(archived, props.ko ? "보관함" : "Archive")}
      {group(deleted, props.ko ? "휴지통" : "Trash")}
    </>
  )
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")
  const index = Array.prototype.indexOf.call(buttons, event.target)
  const last = buttons.length - 1
  let next: number
  switch (event.key) {
    case "Home":
      next = 0
      break
    case "End":
      next = last
      break
    case "ArrowDown":
      next = index === last ? 0 : index + 1
      break
    case "ArrowUp":
      next = index === 0 ? last : index - 1
      break
    default:
      return
  }
  event.preventDefault()
  buttons[next]?.focus()
}

function SessionRow({
  item,
  ko,
  selectedId,
  pending,
  open,
  edit,
}: Omit<Props, "items"> & { item: Session }) {
  const { projectId, workspaceId, sessionId, revision } = item
  const entry = { projectId, workspaceId, sessionId, revision }
  const [panel, setPanel] = useState<"first" | "last" | "rename" | null>(null)
  const menu = panel === "first" || panel === "last"
  const trigger = useRef<HTMLButtonElement>(null)
  const actions = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (panel === "rename") {
      input.current?.focus()
      input.current?.select()
    } else if (panel) {
      const buttons = actions.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")
      buttons?.[panel === "last" ? buttons.length - 1 : 0]?.focus()
    }
  }, [panel])
  function close() {
    setPanel(null)
    trigger.current?.focus()
  }
  function request(change: Edit) {
    close()
    edit(change)
  }
  function choice(name: string, run: () => void, blocked = false) {
    return (
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        disabled={pending}
        aria-disabled={blocked || pending}
        onClick={blocked ? undefined : run}
      >
        {name}
      </button>
    )
  }
  const busy = item.state === "running" || item.state === "approval" || item.state === "question"
  const active = item.folder === "active"
  const title = sessionTitle(item, ko)
  const description = useId()
  const [Icon, korean, english, color] = status[item.state]
  const detail = `${ko ? korean : english} · ${item.kind === "local" ? "Local" : "Worktree"} · ${item.sessionId.slice(0, 8)}`
  const label = `${title} ${ko ? "메뉴" : "menu"}`
  return (
    <li
      className="session-row"
      onBlur={(event) => {
        if (menu && !event.currentTarget.contains(event.relatedTarget)) setPanel(null)
      }}
    >
      <span className="sr-only" id={description} aria-live="polite">
        {detail}
      </span>
      {active ? (
        <button
          className="session-title"
          type="button"
          disabled={pending}
          aria-current={item.sessionId === selectedId}
          aria-describedby={description}
          title={`${title} — ${detail}`}
          onClick={() => {
            setPanel(null)
            open(item)
          }}
        >
          <Icon aria-hidden="true" color={`var(--${color})`} />
          <bdi className="truncate">{title}</bdi>
          {item.pinned && <Pin className="ml-auto" aria-hidden="true" />}
        </button>
      ) : (
        <bdi className="session-title truncate" title={`${title} — ${detail}`}>
          {title}
        </bdi>
      )}
      <button
        type="button"
        className="session-toggle"
        ref={trigger}
        disabled={pending}
        aria-label={label}
        title={label}
        aria-describedby={description}
        aria-expanded={menu}
        aria-haspopup="menu"
        onClick={() => setPanel(menu ? null : "first")}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault()
            setPanel(event.key === "ArrowDown" ? "first" : "last")
          }
        }}
      >
        <Ellipsis />
      </button>
      {menu && (
        <div
          className="session-actions"
          role="menu"
          aria-label={label}
          ref={actions}
          onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "Tab") close()
            else moveFocus(event)
          }}
        >
          {active ? (
            <>
              {choice(ko ? "이름 변경" : "Rename", () => setPanel("rename"))}
              {choice(item.pinned ? (ko ? "고정 해제" : "Unpin") : ko ? "고정" : "Pin", () =>
                request({ ...entry, action: "pin", pinned: !item.pinned }),
              )}
              {choice(
                ko ? "보관" : "Archive",
                () => request({ ...entry, action: "archive" }),
                busy,
              )}
            </>
          ) : (
            choice(ko ? "복원" : "Restore", () => request({ ...entry, action: "restore" }))
          )}
          {item.folder === "deleted"
            ? choice(
                ko ? "영구 삭제" : "Delete permanently",
                () => request({ ...entry, action: "purge" }),
                busy,
              )
            : choice(ko ? "삭제" : "Delete", () => request({ ...entry, action: "delete" }), busy)}
        </div>
      )}
      {panel === "rename" && (
        <form
          className="session-actions session-rename"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              if (event.key === "Enter") event.preventDefault()
              return
            }
            if (event.key === "Escape") close()
          }}
          onSubmit={(event) => {
            event.preventDefault()
            const title = input.current?.value.trim()
            if (title && !pending) request({ ...entry, action: "rename", title })
          }}
        >
          <input
            ref={input}
            aria-label={ko ? "세션 이름" : "Session name"}
            defaultValue={item.title}
            required
            pattern=".*\S.*"
            disabled={pending}
          />
          <button type="submit" disabled={pending}>
            {ko ? "저장" : "Save"}
          </button>
          <button type="button" onClick={close}>
            {ko ? "취소" : "Cancel"}
          </button>
        </form>
      )}
    </li>
  )
}
