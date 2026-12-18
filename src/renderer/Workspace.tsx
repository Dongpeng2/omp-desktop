import {
  Bot,
  FileStack,
  FolderOpen,
  GitBranch,
  GitCompare,
  ListChecks,
  PanelLeft,
  PanelRight,
  Search,
  Settings2,
  SquarePen,
  SquareTerminal,
} from "lucide-react"
import { lazy, Suspense, useEffect, useEffectEvent, useReducer, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { CodeSelection, FileEntry, FileTarget } from "../shared/files"
import type { ErrorCode, QuitBlocked } from "../shared/ipc"
import type { NoticeDisplay } from "../shared/notifications"
import type { RuntimeStatus } from "../shared/runtime-api"
import type { Action, Layout, Settings } from "../shared/settings"
import type { UpdateSnapshot } from "../shared/updates"
import { AgentDefinitions } from "./AgentDefinitions"
import { Catalog } from "./Catalog"
import { ChangesPanel } from "./ChangesPanel"
import { FileBrowser } from "./FileBrowser"
import { InboxButton, InboxDialog, useInbox } from "./Inbox"
import { Close, Palette, type RenderPalette } from "./Palette"
import { Panels } from "./Panels"
import { actionNames, binding, Preferences, Shortcuts } from "./Preferences"
import { ProjectList, ProjectPermission, useProjects } from "./ProjectControls"
import { ProjectMcp } from "./ProjectMcp"
import { ProjectRules } from "./ProjectRules"
import { ProjectSkills } from "./ProjectSkills"
import { Report } from "./Report"
import { RuntimeSetup } from "./RuntimeSetup"
import { SessionList, sessionTitle } from "./SessionList"
import { Folders, NewSession, SessionView } from "./SessionView"
import { categoryNames, SettingsDialog, type SettingsPage } from "./SettingsDialog"
import { UpdateNotice } from "./UpdateNotice"
import { Updates } from "./Updates"
import { type Meter, UsageDialog, UsageStatus } from "./Usage"
import { useSessions } from "./useSessions"

const TerminalDeck = lazy(() => import("./TerminalDeck"))
const OmpSettings = lazy(() => import("./OmpSettings"))
const FileEditor = lazy(() =>
  import("./FileEditor").then(({ FileEditor }) => ({ default: FileEditor })),
)

function runtimeLabel({ state, current }: RuntimeStatus, ko: boolean) {
  if (!current) {
    if (state === "checking") return ko ? "OMP 확인 중" : "Checking OMP"
    return ko ? "OMP 연결 안 됨" : "OMP disconnected"
  }
  if (state !== "management") return `${ko ? "OMP 연결됨" : "OMP connected"} · v${current.version}`

  const noModels = current.management === "noModels"
  return ko
    ? `OMP v${current.version} 설치됨 · 대화 불가: ${noModels ? "모델 없음" : "연결 시작 실패"}`
    : `OMP v${current.version} installed · Chat unavailable: ${noModels ? "no models" : "startup failed"}`
}

function QuitNotice({ ko }: { ko: boolean }) {
  const [reason, set] = useState<QuitBlocked>()
  useEffect(() => window.desktop.app.onQuitBlocked(set), [])
  useEffect(() => {
    if (!reason) return
    const clear = () => set(undefined)
    window.addEventListener("keydown", clear, true)
    window.addEventListener("pointerdown", clear, true)
    return () => {
      window.removeEventListener("keydown", clear, true)
      window.removeEventListener("pointerdown", clear, true)
    }
  }, [reason])
  if (!reason) return null
  const text = {
    system: ko
      ? "저장하지 않은 작업이 있어 Windows 종료를 보류했습니다. 작업을 확인한 뒤 트레이에서 종료하세요."
      : "Windows shutdown paused. Check your work, then quit from the tray.",
    save: ko
      ? "창 위치를 저장하지 못했습니다. 설정 원본은 유지됩니다. 저장하지 않고 종료하려면 트레이에서 다시 종료하세요."
      : "Window position wasn’t saved. Settings are unchanged. Choose Quit again to exit without saving the position.",
    busy: ko
      ? "작업 정리를 마치지 못했습니다. 입력과 실행 중인 작업을 확인한 뒤 다시 종료하세요."
      : "Cleanup is incomplete. Check your drafts and running tasks, then try quitting again.",
  }
  const alert = (
    <p className="persistence-warning shrink-0 px-4 py-2" role="alert">
      {text[reason]}
    </p>
  )
  const modal = Array.from(document.querySelectorAll("dialog:modal")).at(-1)
  return modal ? createPortal(alert, modal.querySelector(".settings-page") ?? modal) : alert
}

export function Workspace({
  settings,
  ko,
  readOnly,
  onChange,
  onTransfer,
}: {
  settings: Settings
  readOnly: boolean
  onTransfer: (
    action: "import" | "export",
  ) => Promise<ErrorCode | "applied" | "unchanged" | "exported">
  ko: boolean
  onChange: (patch: Partial<Settings>) => void
}) {
  const { layout, shortcuts } = settings
  const [modal, setModal] = useState<"inbox" | "palette" | "usage" | SettingsPage | null>(null)
  const flush = useRef<(() => Promise<unknown>) | null>(null)
  const projectState = useProjects(ko, flush)
  const { current, selection } = projectState
  const sessions = useSessions(ko, projectState, flush, modal === "palette")
  const view = sessions.active
  const [paletteOwner, setPaletteOwner] = useState<string>()
  const stalePalette = modal === "palette" && paletteOwner !== view?.generation
  useEffect(() => {
    if (stalePalette) setModal(null)
  }, [stalePalette])
  const [todoTarget, setTodoTarget] = useState<HTMLDivElement | null>(null)
  const [editingFile, setDocument] = useState<{
    target: FileTarget
    entry: FileEntry
    inspectionId?: string
  }>()
  const [epoch, setEpoch] = useState(0)
  const target = current?.trusted
    ? {
        projectId: current.projectId,
        workspaceId: view?.workspace.workspaceId ?? current.workspaceId,
      }
    : undefined
  const inbox = useInbox(!selection.storageReadOnly)
  const [display, setDisplay] = useState<NoticeDisplay>()
  const [lookupError, setLookupError] = useState<ErrorCode>()
  const openInbox = () => {
    inbox.go("start")
    if (!inbox.cursor) inbox.refresh()
    setDisplay(undefined)
    setLookupError(undefined)
    setModal("inbox")
  }
  async function followNotice(id: string) {
    setLookupError(undefined)
    const code = await sessions.follow(id, (target) => {
      setDisplay(target)
      if (target.status === "request") setModal(null)
    })
    if (code) setLookupError(code)
  }
  const activate = useEffectEvent((id: string | null) => {
    if (
      modal ||
      editingFile ||
      sessions.pending ||
      selection.storageReadOnly ||
      document.hidden ||
      !document.hasFocus() ||
      document.querySelector("dialog[open]")
    )
      return
    openInbox()
    if (id) void followNotice(id)
  })
  useEffect(() => window.desktop.notifications.onOpen((id) => activate(id)), [])
  const connected =
    view && sessions.connected && !sessions.pending
      ? {
          projectId: view.session.projectId,
          workspaceId: view.session.workspaceId,
          sessionId: view.session.sessionId,
          generation: view.generation,
        }
      : undefined
  const comment = useRef<((code: CodeSelection) => void) | null>(null)
  const onComment =
    connected && !projectState.pending && !selection.storageReadOnly
      ? (code: CodeSelection) => comment.current?.(code)
      : undefined
  const [meter, setMeter] = useState<Meter>()
  const [turnEnd, onTurnEnd] = useReducer((revision: number) => revision + 1, 0)
  const shown =
    meter && meter.generation === view?.generation && sessions.connected
      ? meter.value
      : sessions.connected
        ? undefined
        : null
  const newTask = ko ? "새 작업" : "New task"
  const { runtime: setup, ompSettings, catalog, diagnostics } = categoryNames(ko)
  const ProjectPanel =
    modal === "rules"
      ? ProjectRules
      : modal === "skills"
        ? ProjectSkills
        : modal === "mcp"
          ? ProjectMcp
          : undefined
  const sessionGroups = Map.groupBy(sessions.items, (item) => item.projectId)
  const known = new Map(selection.projects.map((project) => [project.projectId, project.name]))
  const detached = sessions.items.filter((item) => !known.has(item.projectId))
  const start = () => (current ? projectState.select(current.projectId) : projectState.open())
  const [runtime, setRuntime] = useState<RuntimeStatus>({ state: "checking", candidates: [] })
  const connectionLabel = runtimeLabel(runtime, ko)
  const management =
    runtime.state === "management" ? (ko ? "관리 전용" : "Management only") : undefined
  const sessionList = {
    ko,
    selectedId: view?.session.sessionId,
    pending: sessions.pending || runtime.state === "checking",
    open: sessions.open,
    edit: sessions.edit,
  }
  const [updates, setUpdates] = useState<UpdateSnapshot>()
  const [updateError, setUpdateError] = useState(false)
  const [notice, setNotice] = useState<string>()
  useEffect(() => {
    const api = window.desktop.desktopUpdate
    function apply(value: UpdateSnapshot) {
      setUpdates((current) => (!current || current.revision < value.revision ? value : current))
    }
    const detach = api.onChanged(apply)
    void api
      .state()
      .then((response) => {
        if (response.ok) apply(response.data)
        else setUpdateError(true)
      })
      .catch(() => setUpdateError(true))
    return detach
  }, [])
  useEffect(() => {
    window.desktop.runtime
      .inspect()
      .then((result) => {
        if (result.ok) setRuntime(result.data)
        else setRuntime({ state: "failed", candidates: [] })
      })
      .catch(() => setRuntime({ state: "failed", candidates: [] }))
  }, [])
  const preferenceWarning = readOnly && (
    <p role="alert" className="persistence-warning">
      {ko
        ? "설정을 저장할 수 없습니다. 원본은 유지됩니다. 설정 파일과 쓰기 권한을 확인한 뒤 다시 시작하세요."
        : "Settings cannot be saved. The original is preserved. Check the file and write permissions, then restart."}
    </p>
  )
  const storageWarning = selection.storageReadOnly && (
    <p role="alert" className="max-w-prose break-keep text-sm text-(--warning)">
      {ko
        ? "프로젝트·세션 저장소(desktop.sqlite)를 열지 못해 원본을 보존하고 OMP 연결을 차단했습니다. 앱을 종료하고 데이터 폴더 전체를 별도 백업하세요. 쓰기 권한을 확인한 뒤 호환 버전으로 다시 열거나, 정상 백업을 별도 사본으로 복구하세요."
        : "The project and session database (desktop.sqlite) could not be opened. The original is preserved and OMP connections are blocked. Quit, back up the entire data folder, and check write access. Reopen with a compatible version or restore a verified backup to a separate copy."}
    </p>
  )
  const open = ko ? "폴더 열기" : "Open folder"
  const branch = sessions.status?.git.branch
  const path = view?.workspace.displayPath ?? current?.displayPath
  const [transfer, setTransfer] = useState<Awaited<ReturnType<typeof onTransfer>> | "pending">()
  const close = () => {
    setModal(null)
    setDisplay(undefined)
    setNotice(undefined)
    setTransfer(undefined)
  }
  const feedback = {
    applied: ko ? "설정을 적용했습니다." : "Settings applied.",
    unchanged: ko ? "달라진 설정이 없습니다." : "No settings changed.",
    exported: ko ? "설정을 내보냈습니다." : "Settings exported.",
    cancelled: ko ? "취소했습니다." : "Cancelled.",
    pending: ko ? "파일을 확인하고 있습니다." : "Checking file…",
  }
  const names = actionNames(ko)
  const changeLayout = (patch: Partial<Layout>) => onChange({ layout: { ...layout, ...patch } })
  const actions: Record<Action, () => void> = {
    palette: () => {
      setPaletteOwner(view?.generation)
      setModal("palette")
    },
    settings: () => setModal("settings"),
    sidebar: () => changeLayout({ left: !layout.left }),
    tools: () => changeLayout({ right: !layout.right }),
    terminal: () => changeLayout({ terminal: !layout.terminal }),
  }
  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (
      modal ||
      editingFile ||
      (event.target instanceof Element && event.target.closest("dialog[open]"))
    )
      return
    const chord = binding(event)
    if (!chord) return
    const id = (Object.keys(shortcuts) as Action[]).find((key) => shortcuts[key] === chord)
    if (!id) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) actions[id]()
  })
  useEffect(() => {
    window.addEventListener("keydown", keydown, true)
    return () => window.removeEventListener("keydown", keydown, true)
  }, [])

  const search = ko ? "검색" : "Search"
  const projects = ko ? "프로젝트" : "Projects"
  const needsFolder = current
    ? undefined
    : ko
      ? "먼저 프로젝트 폴더를 열어 주세요."
      : "Open a project folder first."
  const tabs = [
    {
      id: "changes",
      name: ko ? "변경 사항" : "Changes",
      icon: GitCompare,
      hint: ko ? "변경 내역을 아직 불러오지 않았습니다." : "Changes haven’t been loaded.",
    },
    {
      id: "files",
      name: ko ? "파일" : "Files",
      icon: FileStack,
      hint: ko ? "폴더를 신뢰한 후 파일을 열 수 있습니다." : "Trust this folder to open files.",
    },
    {
      id: "agents",
      name: ko ? "에이전트" : "Agents",
      icon: Bot,
      hint: ko ? "에이전트 목록을 아직 불러오지 않았습니다." : "Agents haven’t been loaded.",
    },
    {
      id: "todo",
      name: "TODO",
      icon: ListChecks,
      hint:
        sessions.pending || projectState.pending
          ? ko
            ? "세션 확인 중…"
            : "Checking session…"
          : ko
            ? "세션을 열어 할 일을 확인하세요."
            : "Open a session to see its tasks.",
    },
  ] as const
  const active = tabs.find((tab) => tab.id === layout.tab) ?? tabs[0]
  const toggle = (
    id: "sidebar" | "terminal" | "tools",
    pressed: boolean,
    Icon: typeof PanelLeft,
  ) => (
    <button
      type="button"
      aria-label={names[id]}
      title={`${names[id]} (${shortcuts[id]})`}
      className="icon-button"
      aria-pressed={pressed}
      onClick={actions[id]}
    >
      <Icon />
    </button>
  )
  const inboxButton = !selection.storageReadOnly && (
    <InboxButton
      ko={ko}
      count={inbox.page?.unread ?? 0}
      compact={!layout.left}
      onClick={openInbox}
    />
  )
  const left = (
    <nav className="sidebar" aria-label={projects}>
      <button
        type="button"
        disabled={sessions.pending || selection.storageReadOnly}
        onClick={start}
      >
        <SquarePen />
        {newTask}
      </button>
      <button type="button" aria-label={search} onClick={actions.palette}>
        <Search />
        {search}
        <kbd>{shortcuts.palette}</kbd>
      </button>
      {(selection.projects.length > 0 || detached.length > 0 || sessions.folder !== "active") && (
        <Folders ko={ko} sessions={sessions} />
      )}
      <div className="project-tree">
        {!sessions.items.length &&
          !sessions.pending &&
          (sessions.query.trim() || sessions.folder !== "active") && (
            <p role="status" className="hint">
              {sessions.query.trim()
                ? ko
                  ? "일치하는 세션이 없습니다."
                  : "No matching sessions."
                : ko
                  ? "표시할 세션이 없습니다."
                  : "No sessions here."}
            </p>
          )}
        <ProjectList ko={ko} projects={{ ...projectState, pending: sessions.pending }}>
          {(item) => (
            <SessionList {...sessionList} items={sessionGroups.get(item.projectId) ?? []} />
          )}
        </ProjectList>
        {detached.length > 0 && (
          <>
            <h2>{ko ? "연결이 끊긴 폴더" : "Disconnected folders"}</h2>
            <SessionList {...sessionList} items={detached} />
          </>
        )}
      </div>
      {inboxButton}
      <button type="button" aria-label={names.settings} onClick={actions.settings}>
        <Settings2 />
        {names.settings}
        <kbd>{shortcuts.settings}</kbd>
      </button>
    </nav>
  )
  const right = (
    <section className="tools">
      <div className="flex items-center px-2 border-b border-[var(--line)]">
        <div role="tablist" className="flex flex-1" aria-label={names.tools}>
          {tabs.map((tab, index) => (
            <button
              type="button"
              key={tab.id}
              role="tab"
              id={tab.id}
              aria-controls="tool-content"
              aria-selected={tab.id === layout.tab}
              tabIndex={tab.id === layout.tab ? 0 : -1}
              onClick={() => changeLayout({ tab: tab.id })}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
                event.preventDefault()
                const next =
                  tabs[(index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length]
                if (next) {
                  document.getElementById(next.id)?.focus()
                  changeLayout({ tab: next.id })
                }
              }}
            >
              {tab.name}
            </button>
          ))}
        </div>
        <Close ko={ko} onClose={actions.tools} />
      </div>
      <div role="tabpanel" id="tool-content" aria-labelledby={active.id} className="tool-content">
        {active.id === "todo" && view && !sessions.pending && !projectState.pending ? (
          <div className="todo-panel" ref={setTodoTarget} />
        ) : active.id === "files" && target ? (
          <FileBrowser
            key={target.workspaceId}
            ko={ko}
            target={target}
            onOpen={(entry) => setDocument({ entry, target })}
            epoch={epoch}
          />
        ) : active.id === "changes" && current?.trusted ? (
          <ChangesPanel
            onComment={onComment}
            turnEnd={sessions.connected ? turnEnd : undefined}
            key={view ? sessions.selectionEpoch : current.projectId}
            ko={ko}
            link={
              view
                ? {
                    projectId: view.session.projectId,
                    workspaceId: view.session.workspaceId,
                    sessionId: view.session.sessionId,
                    generation: view.generation,
                  }
                : { projectId: current.projectId, workspaceId: current.workspaceId }
            }
          />
        ) : (
          <>
            <active.icon />
            <p>
              {needsFolder ??
                (active.id === "changes"
                  ? ko
                    ? "폴더를 신뢰한 후 변경 기록을 확인하세요."
                    : "Trust this folder to review changes."
                  : active.hint)}
            </p>
          </>
        )}
      </div>
    </section>
  )
  const paletteItems =
    sessionList.pending && sessions.paletteItems?.length ? undefined : sessions.paletteItems
  const palette: RenderPalette | undefined =
    modal === "palette" && !stalePalette
      ? (picker) => (
          <Palette
            ko={ko}
            onClose={close}
            picker={sessions.pending || projectState.pending ? undefined : picker}
            sessionStatus={
              paletteItems === null ? "failed" : paletteItems === undefined ? "loading" : undefined
            }
            commands={[
              ...(Object.keys(actions) as Action[])
                .filter((id) => id !== "palette")
                .map((id) => ({
                  title: names[id],
                  shortcut: shortcuts[id],
                  run: actions[id],
                  fixed: true,
                })),
              { title: open, run: projectState.open, fixed: true },
              { title: newTask, run: start, fixed: true },
              ...(paletteItems ?? []).map((item) => ({
                key: `session:${item.sessionId}`,
                title: `${sessionTitle(item, ko)} · ${known.get(item.projectId) ?? "—"} · ${item.kind === "local" ? "Local" : "Worktree"} · ${item.sessionId.slice(0, 8)}`,
                run: () => sessions.open(item),
              })),
              ...selection.projects.map((p) => ({
                title: `${p.name} · ${p.displayPath}`,
                run: () => projectState.select(p.projectId),
              })),
              { title: setup, run: () => setModal("runtime") },
              { title: ompSettings, run: () => setModal("ompSettings") },
              { title: catalog, run: () => setModal("catalog") },
              ...(!selection.storageReadOnly
                ? [{ title: ko ? "알림함" : "Notifications", run: openInbox }]
                : []),
              ...(view ? [{ title: ko ? "사용량" : "Usage", run: () => setModal("usage") }] : []),
              { title: diagnostics, run: () => setModal("diagnostics") },
            ]}
          />
        )
      : undefined
  const terminal = (
    <Suspense
      fallback={
        <section aria-label={names.terminal} className="terminal">
          <h2>{names.terminal}</h2>
          <p>{needsFolder ?? (ko ? "셸 확인 중…" : "Checking shells…")}</p>
        </section>
      }
    >
      <TerminalDeck
        ko={ko}
        projects={selection.projects}
        visible={layout.terminal}
        suspended={modal !== null || !!editingFile}
        onHide={actions.terminal}
        target={target}
      />
    </Suspense>
  )
  return (
    <>
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden="true" />
          OMP Desktop
        </div>
        {toggle("sidebar", layout.left, PanelLeft)}
        <div className="workspace-location" title={path}>
          {current && (
            <>
              <bdi className="truncate">{current.name}</bdi>
              {branch && <GitBranch aria-hidden="true" />}
              <bdi className="truncate">{branch ?? path}</bdi>
            </>
          )}
        </div>
        {!layout.left && inboxButton}
        {toggle("terminal", layout.terminal, SquareTerminal)}
        {toggle("tools", layout.right, PanelRight)}
      </header>
      <Panels
        ko={ko}
        layout={layout}
        onChange={changeLayout}
        left={left}
        right={right}
        terminal={terminal}
      >
        <main className={view ? "session-view" : "conversation"}>
          <div className="session-notice">
            <QuitNotice ko={ko} />
            {(!modal || modal === "palette") && preferenceWarning}
            {updates?.recovered && (
              <p role="alert">
                {ko
                  ? "Desktop 업데이트를 적용하지 못해 이전 버전으로 열었습니다. 설정과 작업은 유지됩니다."
                  : "Desktop could not finish updating. The previous version reopened with your settings and work."}
              </p>
            )}
            {view && projectState.error && <p role="alert">{projectState.error}</p>}
            {(view || !current?.trusted) && sessions.warning && !sessions.pending && (
              <p role="alert">{sessions.warning}</p>
            )}
            {sessions.pending && !projectState.pending && (
              <p role="status">{ko ? "세션 확인 중…" : "Checking session…"}</p>
            )}
          </div>
          {view ? (
            <SessionView
              comment={comment}
              key={view.generation}
              ko={ko}
              active={view}
              connected={sessions.connected}
              focusNotice={
                display?.status === "request" && display.generation === view.generation
                  ? display
                  : undefined
              }
              inboxOpen={modal === "inbox"}
              clearNotice={() => setDisplay(undefined)}
              onMeter={setMeter}
              onTurnEnd={onTurnEnd}
              todoTarget={todoTarget}
              palette={palette}
              mode={current?.mode ?? "always-ask"}
              onPermission={projectState.permission}
              onTools={sessions.tools}
              flush={flush}
            />
          ) : (
            <div className={current ? "welcome project-home" : "welcome"}>
              <h1>
                <FolderOpen aria-hidden="true" />
                <bdi>
                  {current?.name ??
                    (ko ? "프로젝트를 열어 시작하세요" : "Open a project to get started")}
                </bdi>
              </h1>
              {current ? (
                <>
                  <ProjectPermission
                    ko={ko}
                    projects={{ ...projectState, pending: sessions.pending }}
                  />
                  {projectState.error && (
                    <p role="alert" className="feedback">
                      {projectState.error}
                    </p>
                  )}
                  {current.trusted && (
                    <NewSession
                      key={current.projectId}
                      project={current}
                      ko={ko}
                      sessions={sessions}
                      ready={runtime.state === "ready"}
                    />
                  )}
                </>
              ) : (
                <p>
                  {ko
                    ? "작업할 폴더를 선택하고 OMP 연결을 확인하세요."
                    : "Choose a folder and verify your OMP connection."}
                </p>
              )}
              <div className="actions welcome-actions">
                {!current && (
                  <button
                    type="button"
                    onClick={projectState.open}
                    className="primary"
                    disabled={projectState.pending || selection.storageReadOnly}
                  >
                    {open}
                  </button>
                )}
                {(!current || runtime.state !== "ready") && (
                  <button type="button" className="secondary" onClick={() => setModal("runtime")}>
                    {setup}
                  </button>
                )}
              </div>
              {storageWarning}
              {!current && projectState.error && (
                <p role="alert" className="feedback">
                  {projectState.error}
                </p>
              )}
            </div>
          )}
        </main>
      </Panels>
      <footer className="statusbar">
        {updates && (
          <UpdateNotice
            ko={ko}
            status={updates}
            open={(page, id) => {
              setNotice(id)
              setModal(page)
            }}
          />
        )}
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => setModal("runtime")}
          aria-label={management ? `${connectionLabel} · ${management}` : undefined}
          title={
            runtime.current
              ? `${setup} · RPC-UI v${runtime.current.protocol}${management ? ` · ${management}` : ""}`
              : setup
          }
        >
          <span className="dot" data-state={runtime.state} />
          {connectionLabel}
        </button>
        <button type="button" onClick={actions.terminal}>
          <SquareTerminal />
          {names.terminal}
        </button>
        {branch && (
          <span title={branch}>
            <GitBranch />
            <bdi className="truncate">{branch}</bdi>
          </span>
        )}
        {view && <UsageStatus ko={ko} value={shown} open={() => setModal("usage")} />}
      </footer>
      {editingFile && (
        <Suspense fallback={<p role="status">{ko ? "파일을 여는 중…" : "Opening file…"}</p>}>
          <FileEditor
            onComment={onComment}
            ko={ko}
            {...editingFile}
            onClose={() => {
              setDocument(undefined)
              setEpoch((value) => value + 1)
            }}
          />
        </Suspense>
      )}
      {modal === "inbox" && (
        <InboxDialog
          ko={ko}
          inbox={inbox}
          show={display}
          onClose={close}
          onBack={() => setDisplay(undefined)}
          open={followNotice}
          pending={sessions.pending}
          problem={lookupError}
        />
      )}
      {modal === "usage" && view && (
        <UsageDialog
          key={view.generation}
          active={view}
          connected={sessions.connected}
          projects={selection.projects}
          value={shown}
          onClose={close}
          ko={ko}
        />
      )}
      {!view && palette?.()}
      {modal && modal !== "palette" && modal !== "usage" && modal !== "inbox" && (
        <SettingsDialog
          ko={ko}
          page={modal}
          onSelect={(page) => {
            setNotice(undefined)
            setModal(page)
          }}
          onClose={close}
        >
          {preferenceWarning}
          {(modal === "settings" || modal === "shortcuts") && (
            <p className="hint setting-scope">
              {ko ? "모든 프로젝트에 적용됩니다." : "Applies to all projects."}
            </p>
          )}
          {modal === "shortcuts" && <Shortcuts ko={ko} settings={settings} onChange={onChange} />}
          {modal === "runtime" &&
            (storageWarning || (
              <RuntimeSetup
                ko={ko}
                status={runtime}
                onStatus={setRuntime}
                updates={updates?.omp}
                noticeId={notice}
              />
            ))}
          {modal === "updates" &&
            (updates ? (
              <Updates
                ko={ko}
                readOnly={readOnly}
                status={updates.desktop}
                channel={settings.updateChannel}
                onChannel={(updateChannel) => onChange({ updateChannel })}
              />
            ) : updateError ? (
              <p role="alert">
                {ko ? "업데이트 상태를 읽지 못했습니다." : "Could not read update status."}
              </p>
            ) : (
              <p role="status">{ko ? "업데이트 상태 확인 중…" : "Reading update status…"}</p>
            ))}
          {modal === "ompSettings" &&
            (storageWarning || (
              <Suspense
                fallback={<p role="status">{ko ? "설정 목록 여는 중…" : "Opening settings…"}</p>}
              >
                <OmpSettings
                  key={[runtime.state, current?.revision, view?.generation].join(":")}
                  target={sessions.pending || projectState.pending ? undefined : target}
                  ko={ko}
                  candidateId={
                    runtime.state === "ready" || runtime.state === "management"
                      ? runtime.current?.candidateId
                      : undefined
                  }
                />
              </Suspense>
            ))}
          {modal === "catalog" && (storageWarning || <Catalog ko={ko} session={connected} />)}
          {ProjectPanel &&
            (storageWarning || (
              <ProjectPanel
                key={[
                  ko,
                  modal,
                  modal === "mcp" && (sessions.pending || projectState.pending),
                  modal === "skills" && runtime.state,
                  modal === "skills" && runtime.current?.candidateId,
                  target?.projectId,
                  target?.workspaceId,
                  current?.revision,
                  view?.generation,
                ].join(":")}
                ko={ko}
                connected={runtime.state === "ready"}
                project={current?.name}
                target={
                  modal === "mcp" && (sessions.pending || projectState.pending) ? undefined : target
                }
                worktree={view?.workspace.kind === "worktree"}
                openSkill={
                  target && !editingFile && !sessions.pending && !projectState.pending
                    ? (name, inspectionId) => {
                        close()
                        setDocument({
                          target,
                          inspectionId,
                          entry: { path: `.agents/skills/${name}/SKILL.md`, directory: false },
                        })
                      }
                    : undefined
                }
              />
            ))}
          {modal === "agents" &&
            (storageWarning || (
              <AgentDefinitions
                key={[
                  runtime.state,
                  runtime.current?.candidateId,
                  current?.workspaceId,
                  current?.revision,
                  current?.trusted,
                  view?.generation,
                  sessions.connected,
                ].join(":")}
                ko={ko}
                connected={runtime.state === "ready"}
                trusted={!!current?.trusted}
              />
            ))}
          {modal === "diagnostics" && <Report ko={ko} />}
          {modal === "settings" && (
            <>
              <Preferences ko={ko} settings={settings} onChange={onChange} />
              <section className="settings-files">
                <h2>{ko ? "설정 파일" : "Settings file"}</h2>
                <p className="hint">
                  {ko
                    ? "인증 정보, 프로젝트 신뢰, 대화와 초안은 포함되지 않습니다."
                    : "Excludes credentials, project trust, conversations and drafts."}
                </p>
                <div className="actions">
                  {(["export", "import"] as const).map((action) => (
                    <button
                      key={action}
                      type="button"
                      className="secondary"
                      disabled={readOnly || transfer === "pending"}
                      onClick={async () => {
                        setTransfer("pending")
                        setTransfer(await onTransfer(action))
                      }}
                    >
                      {action === "export"
                        ? ko
                          ? "설정 내보내기"
                          : "Export settings"
                        : ko
                          ? "설정 가져오기"
                          : "Import settings"}
                    </button>
                  ))}
                </div>
                {transfer &&
                  (transfer in feedback ? (
                    <p role="status" className="feedback">
                      {feedback[transfer as keyof typeof feedback]}
                    </p>
                  ) : (
                    <p role="alert" className="feedback">
                      {transfer === "invalid"
                        ? ko
                          ? "올바른 설정 파일을 선택하세요."
                          : "Select a valid settings file."
                        : ko
                          ? "작업을 마치지 못했습니다. 파일 변경, 새 파일 이름과 권한을 확인하세요."
                          : "Check for file changes, choose a new filename and verify permissions."}
                    </p>
                  ))}
              </section>
            </>
          )}
        </SettingsDialog>
      )}
    </>
  )
}
