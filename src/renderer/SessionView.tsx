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
import "./project.css"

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
      <fieldset className="session-folders" aria-label={ko ? "세션 폴더" : "Session folders"}>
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
      </fieldset>
      <input
        className="filter-sessions"
        type="search"
        maxLength={512}
        value={sessions.query}
        aria-label={ko ? "세션 검색" : "Search sessions"}
        placeholder={ko ? "세션·프로젝트 검색" : "Session or project"}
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
  const creating = git?.state === "ready" && branch !== undefined
  const recovery = status?.pending.length === 1 ? status.pending[0] : undefined
  const refresh = ko ? "다시 확인" : "Refresh"
  const start = ko ? "Worktree에서 시작" : "Start in Worktree"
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
  }
  return (
    <div className="grid w-full min-w-0 gap-3 border-t border-(--line) pt-4 wrap-anywhere">
      <div className="actions">
        <h2>{ko ? "새 세션" : "New session"}</h2>
        <div className="hint flex min-w-0 items-center gap-2">
          {git?.state === "ready" ? (
            <>
              <GitBranch />
              <bdi className="select-text">{git.branch ?? "HEAD"}</bdi>
              {git.changes !== undefined && (
                <span className="shrink-0">
                  {ko
                    ? `변경 ${git.changes}건`
                    : `${git.changes} ${git.changes === 1 ? "change" : "changes"}`}
                </span>
              )}
            </>
          ) : (
            <span>{git ? why[git.state] : ko ? "작업 위치 확인 중" : "Checking workspace"}</span>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label={refresh}
            title={refresh}
            onClick={sessions.refreshStatus}
          >
            <RefreshCw />
          </button>
        </div>
      </div>
      <div className="actions">
        <button
          type="button"
          disabled={disabled}
          className={creating || recovery ? "secondary" : "primary"}
          onClick={() => create(project)}
        >
          <MessagesSquare />
          {ko ? "Local 세션 시작" : "Start Local session"}
        </button>
        {git?.state === "ready" && (
          <button
            type="button"
            disabled={disabled}
            className="secondary"
            onClick={() => setBranch(branch === undefined ? "" : undefined)}
            aria-expanded={creating}
          >
            <GitFork />
            {ko ? "Worktree 만들기" : "New Worktree"}
          </button>
        )}
      </div>
      {creating && (
        <form
          className="actions"
          onSubmit={(e) => {
            e.preventDefault()
            if (branch && !disabled) void worktree({ branch })
          }}
        >
          <label className="flex min-w-0 flex-auto items-center gap-2">
            {ko ? "새 브랜치" : "New branch"}
            <input
              className="min-w-0 flex-1"
              required
              maxLength={240}
              value={branch}
              onChange={(e) => setBranch(e.currentTarget.value)}
            />
          </label>
          <button
            type="submit"
            className={recovery ? "secondary" : "primary"}
            disabled={disabled || !branch}
          >
            {ko ? "만들고 시작" : "Create and start"}
          </button>
        </form>
      )}
      {sessions.warning && !pending && (
        <p className="feedback" role="alert">
          {sessions.warning}
        </p>
      )}
      {status?.pending.map((item) => (
        <div key={item.id} className="grid min-w-0 justify-items-start gap-1 pt-2">
          <strong className="text-(--warning)">
            {ko ? "미등록 Worktree" : "Unregistered Worktree"} ·{" "}
            <bdi className="select-text">{item.branch}</bdi>
          </strong>
          <bdi id={item.id} className="hint select-text">
            {item.displayPath}
          </bdi>
          <span className="hint">
            {ko
              ? "연결이 안 되면 위치와 커밋을 직접 확인하세요. 자동 삭제하지 않습니다."
              : "If reconnection fails, inspect the path and commit. No automatic deletion."}
          </span>
          <button
            type="button"
            className={recovery === item ? "primary mt-1" : "secondary mt-1"}
            aria-describedby={item.id}
            disabled={disabled}
            onClick={() => worktree({ intentId: item.id })}
          >
            {ko ? "확인하고 연결" : "Check and connect"}
          </button>
        </div>
      ))}
      {status?.worktrees.map((item) => (
        <div key={item.workspaceId} className="actions border-t border-(--line) pt-3">
          <bdi className="hint min-w-0 flex-[1_1_220px] select-text">{item.displayPath}</bdi>
          <button
            type="button"
            className="secondary"
            aria-label={`${start}: ${item.displayPath}`}
            disabled={disabled}
            onClick={() => create(item)}
          >
            <GitFork />
            {start}
          </button>
        </div>
      ))}
      {!ready && (
        <p className="hint">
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
  const title = sessionTitle(session, ko)
  const modelId = model && `${model.provider}/${model.id}`
  return (
    <>
      <div className="session-heading">
        <h1 className="truncate select-text" title={title}>
          {title}
        </h1>
        <div className="session-meta hint select-text">
          <span className="truncate" title={workspace.displayPath}>
            {workspace.kind === "local" ? "Local" : "Worktree"} · <bdi>{workspace.displayPath}</bdi>
          </span>
          {modelId && (
            <bdi className="truncate" title={modelId}>
              {modelId}
            </bdi>
          )}
          {thinking && (
            <span className="truncate" title={thinking}>
              {ko ? "추론" : "Reasoning"}: <bdi>{thinking}</bdi>
            </span>
          )}
        </div>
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
