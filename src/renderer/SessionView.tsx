import {
  Archive,
  GitBranch,
  GitFork,
  History,
  MessagesSquare,
  RefreshCw,
  Trash2,
} from "lucide-react"
import { lazy, Suspense, useEffect, useState } from "react"
import type { Project } from "../shared/runtime"
import type { Snapshot } from "../shared/session"
import { sessionTitle } from "./SessionList"
import type { SessionControls } from "./useSessions"

const Timeline = lazy(() => import("./Timeline").then(({ Timeline }) => ({ default: Timeline })))
type Props = { ko: boolean; sessions: SessionControls }
export function Folders({ ko, sessions }: Props) {
  const labels = ko ? ["대화", "보관함", "휴지통"] : ["Chats", "Archive", "Trash"]
  const folders = [
    ["active", MessagesSquare],
    ["archived", Archive],
    ["deleted", Trash2],
  ] as const
  return (
    <>
      <div className="session-folders">
        {folders.map(([key, Icon], index) => (
          <button
            type="button"
            key={key}
            onClick={() => {
              if (sessions.folder !== key) sessions.changeFolder(key)
            }}
            aria-pressed={sessions.folder === key}
          >
            <Icon />
            {labels[index]}
          </button>
        ))}
      </div>
      <input
        className="filter-sessions"
        type="search"
        maxLength={512}
        value={sessions.query}
        aria-label={ko ? "세션 검색" : "Search sessions"}
        placeholder={ko ? "세션 또는 프로젝트 검색" : "Filter by session or project"}
        onChange={(e) => sessions.setQuery(e.currentTarget.value)}
      />
    </>
  )
}

export function NewSession({
  ko,
  sessions,
  project,
  ready,
}: Props & { project: Project; ready: boolean }) {
  const [branch, setBranch] = useState<string>()
  const { status, pending, create, worktree } = sessions
  const disabled = pending || !ready
  const git = status?.git
  const why = {
    local: ko
      ? "Git 저장소가 아니어서 Worktree를 만들 수 없습니다."
      : "Not a Git repository. Worktrees are unavailable.",
    unavailable: ko
      ? "Git을 찾을 수 없거나 저장소를 확인하지 못해 Worktree를 만들 수 없습니다."
      : "Git or repository unavailable. Cannot create a Worktree.",
    unborn: ko
      ? "첫 커밋 이후에 Worktree를 만들 수 있습니다."
      : "Commit first to create a Worktree.",
    ready: undefined,
  }
  return (
    <div className="new-session">
      <div className="flex flex-wrap items-center gap-2 text-sm text-(--muted)">
        <GitBranch />
        {git
          ? (why[git.state] ?? (
              <>
                <bdi className="truncate">{git.branch ?? "HEAD"}</bdi> ·{" "}
                {ko ? `변경 ${git.changes}건` : `${git.changes} changes`}
              </>
            ))
          : ko
            ? "작업 위치 확인 중"
            : "Checking workspace"}
        <button type="button" title={ko ? "다시 확인" : "Refresh"} onClick={sessions.refreshStatus}>
          <RefreshCw />
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={disabled}
          className="primary"
          onClick={() => create(project)}
        >
          <MessagesSquare />
          {ko ? "Local 세션 시작" : "Start Local session"}
        </button>
        {git?.state === "ready" && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setBranch(branch === undefined ? "" : undefined)}
            aria-expanded={branch !== undefined}
          >
            <GitFork />
            {ko ? "Worktree 만들기" : "New Worktree"}
          </button>
        )}
      </div>
      {branch !== undefined && git?.state === "ready" && (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (branch && !disabled) void worktree({ branch })
          }}
        >
          <input
            className="filter-sessions"
            aria-label={ko ? "새 브랜치" : "New branch"}
            placeholder={ko ? "새 브랜치" : "New branch"}
            required
            maxLength={240}
            value={branch}
            onChange={(e) => setBranch(e.currentTarget.value)}
          />
          <button type="submit" className="primary" disabled={disabled || !branch}>
            {ko ? "만들고 시작" : "Create and start"}
          </button>
        </form>
      )}
      {status?.pending.map((item) => (
        <div key={item.id} className="grid gap-1 text-(--warning)">
          <strong>
            {ko ? "미등록 Worktree" : "Unregistered Worktree"} · {item.branch}
          </strong>
          <bdi className="select-text">{item.displayPath}</bdi>
          <span>
            {ko
              ? "연결이 안 되면 위치와 커밋을 직접 확인하세요. 자동 삭제하지 않습니다."
              : "If reconnection fails, inspect the path and commit. No automatic deletion."}
          </span>
          <button type="button" disabled={disabled} onClick={() => worktree({ intentId: item.id })}>
            {ko ? "확인하고 연결" : "Check and connect"}
          </button>
        </div>
      ))}
      {status?.worktrees.map((item) => (
        <button
          type="button"
          disabled={disabled}
          key={item.workspaceId}
          onClick={() => create(item)}
        >
          <GitFork />
          <bdi>{item.displayPath}</bdi>
        </button>
      ))}
      {!ready && (
        <p>
          {ko
            ? "세션을 시작하려면 OMP 기본 연결을 확인하세요."
            : "Verify the normal OMP connection to start a session."}
        </p>
      )}
    </div>
  )
}

export function SessionView({ ko, active }: { ko: boolean; active: Snapshot }) {
  const { session, model, thinking, workspace, history, generation } = active
  const [messages, setMessages] = useState(history.messages)
  const [failed, setFailed] = useState(false)
  const [first, retry] = useState(history)
  const { projectId, workspaceId, sessionId } = session
  useEffect(() => {
    let current = true
    async function load() {
      if (!first.nextCursor) return
      let cursor = first.nextCursor
      const rows = first.messages.slice()
      const owner = { projectId, workspaceId, sessionId, generation }
      setFailed(false)
      while (current && cursor) {
        let next = await window.desktop.session.history({ ...owner, cursor })
        if (!current) return
        if (!next.ok && next.error.code === "stale") {
          next = await window.desktop.session.history(owner)
          if (!current) return
          rows.length = 0
        }
        if (!next.ok) {
          setFailed(true)
          return
        }
        rows.push(...next.data.messages)
        cursor = next.data.nextCursor ?? ""
      }
      if (current) setMessages(rows)
    }
    void load().catch(() => {
      if (current) setFailed(true)
    })
    return () => {
      current = false
    }
  }, [first, generation, sessionId, workspaceId, projectId])
  const loading = ko ? "대화 이력을 읽는 중" : "Reading conversation history"
  return (
    <>
      <div className="session-heading">
        <h1 className="truncate">{sessionTitle(session, ko)}</h1>
        <span className="truncate select-text" title={workspace.displayPath}>
          {workspace.kind === "local" ? "Local" : "Worktree"} · <bdi>{workspace.displayPath}</bdi>
        </span>
        {model && (
          <span className="truncate select-text">
            {model.provider}/{model.id}
            {thinking && ` · ${thinking}`}
          </span>
        )}
        {failed && (
          <button type="button" onClick={() => retry({ ...history })}>
            <History />
            {ko ? "작업 후 이력 다시 읽기" : "Retry history after the task"}
          </button>
        )}
      </div>
      {messages.length ? (
        <Suspense fallback={<p>{loading}</p>}>
          <Timeline ko={ko} sessionId={session.sessionId} messages={messages} />
        </Suspense>
      ) : (
        <div className="grid place-content-center justify-items-center gap-2 text-(--muted)">
          <MessagesSquare />
          {history.nextCursor ? loading : ko ? "저장된 대화가 없습니다." : "No saved messages."}
        </div>
      )}
    </>
  )
}
