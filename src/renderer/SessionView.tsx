import {
  Archive,
  GitBranch,
  GitFork,
  History,
  MessagesSquare,
  RefreshCw,
  Trash2,
} from "lucide-react"
import {
  lazy,
  type RefObject,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { CodeSelection } from "../shared/files"
import type { NoticeDisplay } from "../shared/notifications"
import type { ApprovalMode, Project } from "../shared/runtime"
import type { GitStatus, Snapshot, Workspace } from "../shared/session"
import { CodeComment } from "./CodeComment"
import { Composer } from "./Composer"
import { displayPath } from "./file-name"
import type { RenderPalette } from "./Palette"
import { sessionTitle } from "./SessionList"
import { TodoPanel } from "./ToolActivity"
import { ToolBar } from "./ToolBar"
import { type Meter, useMeter } from "./Usage"
import { useChat } from "./useChat"
import { explanations, type SessionControls, value } from "./useSessions"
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

function showCheck(message: HTMLParagraphElement | null) {
  message?.scrollIntoView({ block: "nearest" })
}

function WorktreeRow({
  ko,
  item,
  sessions,
  ready,
  onReady,
}: Props & { item: Workspace; ready: boolean; onReady: (node: HTMLButtonElement | null) => void }) {
  const [status, setStatus] = useState<GitStatus | "checking" | "failed">()
  const { projectId, workspaceId } = item
  const check = ko ? "Git 상태 확인" : "Check Git status"
  const start = ko ? "Worktree에서 시작" : "Start in Worktree"
  const path = displayPath(item.displayPath)
  const checking = status === "checking"
  async function inspect() {
    if (checking) return
    setStatus("checking")
    try {
      const { git } = await value(window.desktop.session.status({ projectId, workspaceId }))
      setStatus(git.state === "ready" || git.state === "unborn" ? git : "failed")
    } catch {
      setStatus("failed")
    }
  }
  return (
    <div className="grid min-w-0 gap-1 border-t border-(--line) pt-3">
      <div className="actions">
        <bdi className="hint min-w-0 flex-[1_1_220px] select-text">{path}</bdi>
        <button
          type="button"
          className="icon-button"
          ref={onReady}
          title={check}
          aria-label={`${check}: ${path}`}
          aria-disabled={checking}
          disabled={sessions.pending}
          onClick={inspect}
        >
          <RefreshCw />
        </button>
        <button
          type="button"
          className="secondary"
          aria-label={`${start}: ${path}`}
          disabled={!ready || sessions.pending}
          onClick={() => sessions.create(item)}
        >
          <GitFork />
          {start}
        </button>
      </div>
      {status === "failed" ? (
        <p ref={showCheck} role="alert" className="feedback">
          {ko
            ? "작업 위치와 Git 저장소를 확인한 뒤 다시 시도하세요."
            : "Check the workspace and Git repository, then try again."}
        </p>
      ) : (
        status && (
          <p ref={checking ? undefined : showCheck} className="hint select-text" role="status">
            {status === "checking" ? (
              ko ? (
                "Git 상태 확인 중…"
              ) : (
                "Checking Git status…"
              )
            ) : (
              <>
                {ko ? "확인 시점" : "At last check"} ·{" "}
                <bdi>{displayPath(status.branch ?? "HEAD")}</bdi>
                {status.changes !== undefined &&
                  ` · ${ko ? `변경 ${status.changes}건` : `${status.changes} ${status.changes === 1 ? "change" : "changes"}`}`}
              </>
            )}
          </p>
        )
      )}
    </div>
  )
}

export function NewSession({
  ko,
  sessions,
  project,
  ready,
}: Props & { project: Project; ready: boolean }) {
  const [branch, setBranch] = useState<string>()
  const registered = useRef<string>(undefined)
  function focusRegistered(workspaceId: string) {
    registered.current = workspaceId
  }
  const { status, pending, create, worktree } = sessions
  const disabled = pending || !ready
  const git = status?.git
  const creating = git?.state === "ready" && branch !== undefined
  const recovery = status?.pending.length === 1 ? status.pending[0] : undefined
  const refresh = ko ? "다시 확인" : "Refresh"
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
            disabled={pending}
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
            if (branch && !disabled) void worktree({ branch }, "start")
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
            type="button"
            className={ready || recovery ? "secondary" : "primary"}
            disabled={pending || !branch}
            onClick={() =>
              worktree({ branch }, (id) => {
                setBranch(undefined)
                focusRegistered(id)
              })
            }
          >
            {ko ? "Worktree만 만들기" : "Create Worktree only"}
          </button>
          <button
            type="submit"
            className={recovery || !ready ? "secondary" : "primary"}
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
          <div className="actions">
            <button
              type="button"
              className={!ready && recovery === item ? "primary" : "secondary"}
              aria-describedby={item.id}
              disabled={pending}
              onClick={() => worktree({ intentId: item.id }, focusRegistered)}
            >
              {ko ? "등록만 하기" : "Register only"}
            </button>
            <button
              type="button"
              className={ready && recovery === item ? "primary" : "secondary"}
              aria-describedby={item.id}
              disabled={disabled}
              onClick={() => worktree({ intentId: item.id }, "start")}
            >
              {ko ? "확인하고 연결" : "Check and connect"}
            </button>
          </div>
          <span className="hint">
            {ko
              ? "‘확인하고 연결’은 새 세션도 시작합니다."
              : "Check and connect also starts a new session."}
          </span>
        </div>
      ))}
      {status?.worktrees.map((item) => (
        <WorktreeRow
          key={item.workspaceId}
          item={item}
          ko={ko}
          ready={ready}
          sessions={sessions}
          onReady={(button) => {
            if (button && !button.disabled && registered.current === item.workspaceId) {
              registered.current = undefined
              button.focus()
            }
          }}
        />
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

export function SessionView({
  ko,
  active,
  mode,
  onTools,
  onPermission,
  connected,
  onMeter,
  onTurnEnd,
  todoTarget,
  palette,
  flush,
  comment,
  focusNotice,
  clearNotice,
  inboxOpen,
}: {
  ko: boolean
  active: Snapshot
  mode: ApprovalMode
  onPermission: (mode: ApprovalMode) => void
  onTools?: SessionControls["tools"]
  connected: boolean
  onMeter?: (meter: Meter | undefined) => void
  onTurnEnd?: () => void
  todoTarget?: HTMLElement | null
  palette?: RenderPalette
  focusNotice?: NoticeDisplay
  clearNotice?: () => void
  inboxOpen?: boolean
  flush: RefObject<((final?: boolean) => Promise<unknown>) | null>
  comment?: RefObject<((code: CodeSelection) => void) | null>
}) {
  const { session, workspace, history, generation } = active
  const [code, setCode] = useState<CodeSelection>()
  const [messages, setMessages] = useState(history.messages)
  const { controls, draft, problem, toolActions, syncing } = useChat(
    active,
    mode,
    connected,
    (rows) => setMessages((previous) => previous.concat(rows)),
  )
  const issue = draft.error ? { action: "draft" as const, code: draft.error } : problem
  const stage =
    issue &&
    {
      draft: ko ? "초안 저장 실패" : "Draft not saved",
      send: ko ? "전송 미확인" : "Delivery unconfirmed",
      choose: ko ? "모델·추론 변경 실패" : "Model or reasoning change failed",
      stop: ko ? "중단 미확인" : "Stop unconfirmed",
      remove: ko ? "대기 제거 미확인" : "Removal unconfirmed",
      take: ko ? "입력 복구 실패" : "Could not restore input",
      discard: ko ? "폐기 미확인" : "Discard unconfirmed",
    }[issue.action]
  const { options, chat } = controls
  useMeter(
    active,
    connected && !!options && !chat.warning,
    options?.model,
    options?.thinking,
    chat.phase,
    onMeter,
  )
  const model = options ? undefined : active.model
  const thinking = options ? undefined : active.thinking
  useLayoutEffect(() => {
    flush.current = (final) => (final ? draft.handoff() : draft.flush())
    if (comment) comment.current = setCode
    return () => {
      flush.current = null
      if (comment) comment.current = null
    }
  }, [flush, draft.flush, draft.handoff, comment])
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const [readFor, setReadFor] = useState<string | null>()
  const { projectId, workspaceId, sessionId } = session
  const live = chat.phase === "starting" || chat.phase === "running" || chat.phase === "stopping"
  const finished = live || chat.phase === "idle" ? undefined : (chat.runId ?? chat.phase)
  // Gate the first completed frame too, before the history effect starts.
  const reading = !live && readFor !== finished
  const wasLive = useRef(false)
  useEffect(() => {
    const reload = !!finished || attempt > 0
    if (live) wasLive.current = true
    if (live || (!reload && !history.nextCursor)) {
      setReadFor(undefined)
      return
    }
    let current = true
    async function load() {
      const owner = { projectId, workspaceId, sessionId, generation }
      const rows = reload ? [] : history.messages.slice()
      let cursor = reload ? undefined : history.nextCursor
      let restarted = false
      do {
        const next = await window.desktop.session.history(cursor ? { ...owner, cursor } : owner)
        if (!current) return
        if (!next.ok) {
          if (cursor && next.error.code === "stale" && !restarted) {
            restarted = true
            rows.length = 0
            cursor = undefined
            continue
          }
          setFailed(true)
          return
        }
        rows.push(...next.data.messages)
        cursor = next.data.nextCursor
        if (!cursor) break
      } while (current)
      setMessages(rows)
      // 이력과 체크포인트는 같은 잠금을 사용하므로 마지막 페이지를 읽은 다음에만 알린다.
      if (finished && wasLive.current) {
        wasLive.current = false
        onTurnEnd?.()
      }
    }
    setFailed(false)
    setReadFor(null)
    void load()
      .catch(() => {
        if (current) setFailed(true)
      })
      .finally(() => {
        if (current) setReadFor(finished)
      })
    return () => {
      current = false
    }
  }, [history, generation, sessionId, workspaceId, projectId, finished, attempt, live, onTurnEnd])
  const turns = useMemo(
    () => (live && chat.messages.length ? messages.concat(chat.messages) : messages),
    [messages, live, chat.messages],
  )
  const stream = live ? chat.stream : undefined
  const loading = ko ? "대화 이력을 읽는 중" : "Reading conversation history"
  const title = sessionTitle(session, ko)
  const modelId = model && `${model.provider}/${model.id}`
  return (
    <>
      {code && (
        <CodeComment
          ko={ko}
          code={code}
          chat={title}
          draft={draft}
          ready={
            connected &&
            !live &&
            !reading &&
            !controls.pending &&
            !chat.warning &&
            !chat.held.length &&
            !draft.error
          }
          onClose={() => setCode(undefined)}
        />
      )}
      <TodoPanel
        target={todoTarget}
        ko={ko}
        connected={connected}
        syncing={syncing}
        warning={chat.warning}
        phases={chat.tools?.todos}
      />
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
        {issue && (
          <p className="feedback select-text" role="alert">
            {issue.action === "send" && issue.code === "denied"
              ? ko
                ? "전송 거절 · 일반 텍스트인지, 프로젝트 권한이 있는지 확인하세요."
                : "Send denied · Use plain text and check project permissions."
              : `${stage} · ${
                  issue.code === "unsupported" || issue.code === "invalid"
                    ? ko
                      ? "입력과 첨부, 모델 및 추론 수준을 확인하세요."
                      : "Check the input, attachments, model and reasoning level."
                    : explanations[issue.code][ko ? 0 : 1]
                }`}
          </p>
        )}
        {failed && !live && (
          <button type="button" onClick={() => retry((value) => value + 1)}>
            <History />
            {ko ? "작업 후 이력 다시 읽기" : "Retry history after the task"}
          </button>
        )}
      </div>
      {turns.length || stream !== undefined ? (
        <Suspense fallback={<p>{loading}</p>}>
          <Timeline ko={ko} sessionId={session.sessionId} messages={turns} stream={stream} />
        </Suspense>
      ) : (
        <div className="grid min-h-0 overflow-auto place-content-center-safe justify-items-center gap-2 text-(--muted)">
          <MessagesSquare />
          {reading && !live
            ? loading
            : failed
              ? ko
                ? "이력 읽기 실패"
                : "History unavailable"
              : ko
                ? "저장된 대화가 없습니다."
                : "No saved messages."}
        </div>
      )}
      <Composer
        ko={ko}
        {...controls}
        palette={palette}
        onComposition={draft.composition}
        locked={controls.locked || !!code}
        pending={controls.pending || (!!finished && reading)}
        mode={mode}
        onPermission={onPermission}
        onTools={onTools}
        activity={
          connected &&
          chat.tools && (
            <ToolBar
              ko={ko}
              tools={chat.tools}
              focusNotice={focusNotice}
              clearNotice={clearNotice}
              inboxOpen={inboxOpen}
              actions={toolActions}
              ready={
                !!options?.confirmed &&
                !controls.pending &&
                !live &&
                !reading &&
                !chat.warning &&
                !chat.held.length
              }
              draftEmpty={!controls.body}
            />
          )
        }
        connected={connected}
      />
    </>
  )
}
