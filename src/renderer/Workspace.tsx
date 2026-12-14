import {
  Bot,
  FileStack,
  FolderOpen,
  GitCompare,
  PanelLeft,
  PanelRight,
  Search,
  Settings2,
  SquarePen,
  SquareTerminal,
} from "lucide-react"
import { useEffect, useEffectEvent, useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import type { RuntimeStatus } from "../shared/runtime-api"
import type { Action, Layout, Settings } from "../shared/settings"
import { Catalog } from "./Catalog"
import { Close, Modal, Palette } from "./Palette"
import { Panels } from "./Panels"
import { actionNames, binding, Preferences } from "./Preferences"
import { ProjectList, ProjectPermission, useProjects } from "./ProjectControls"
import { Report } from "./Report"
import { RuntimeSetup } from "./RuntimeSetup"
import { SessionList, sessionTitle } from "./SessionList"
import { Folders, NewSession, SessionView } from "./SessionView"
import { useSessions } from "./useSessions"

export function Workspace({
  settings,
  ko,
  onChange,
  onTransfer,
}: {
  settings: Settings
  onTransfer: (
    action: "import" | "export",
  ) => Promise<ErrorCode | "applied" | "unchanged" | "exported">
  ko: boolean
  onChange: (patch: Partial<Settings>) => void
}) {
  const { layout, shortcuts } = settings
  const [modal, setModal] = useState<
    "palette" | "settings" | "runtime" | "catalog" | "diagnostics" | null
  >(null)
  const projectState = useProjects(ko)
  const { current, selection } = projectState
  const sessions = useSessions(ko, projectState)
  const view = sessions.active
  const newTask = ko ? "새 작업" : "New task"
  const catalog = ko ? "제공자·모델" : "Providers & models"
  const sessionGroups = Map.groupBy(sessions.items, (item) => item.projectId)
  const known = new Map(selection.projects.map((project) => [project.projectId, project.name]))
  const detached = sessions.items.filter((item) => !known.has(item.projectId))
  const start = () => (current ? projectState.select(current.projectId) : projectState.open())
  const sessionList = {
    ko,
    selectedId: view?.session.sessionId,
    pending: sessions.pending,
    open: sessions.open,
    edit: sessions.edit,
  }
  const [runtime, setRuntime] = useState<RuntimeStatus>({ state: "checking", candidates: [] })
  useEffect(() => {
    window.desktop.runtime
      .inspect()
      .then((result) => {
        if (result.ok) setRuntime(result.data)
        else setRuntime({ state: "failed", candidates: [] })
      })
      .catch(() => setRuntime({ state: "failed", candidates: [] }))
  }, [])
  const setup = ko ? "OMP 준비" : "Set up OMP"
  const diagnostics = ko ? "진단 센터" : "Diagnostics"
  const storageWarning = selection.storageReadOnly && (
    <p role="alert" className="max-w-prose break-keep text-sm text-(--warning)">
      {ko
        ? "프로젝트·세션 저장소(desktop.sqlite)를 열지 못해 원본을 보존하고 OMP 연결을 차단했습니다. 앱을 종료하고 데이터 폴더 전체를 별도 백업하세요. 쓰기 권한을 확인한 뒤 호환 버전으로 다시 열거나, 정상 백업을 별도 사본으로 복구하세요."
        : "The project and session database (desktop.sqlite) could not be opened. The original is preserved and OMP connections are blocked. Quit, back up the entire data folder, and check write access. Reopen with a compatible version or restore a verified backup to a separate copy."}
    </p>
  )
  const open = ko ? "폴더 열기" : "Open folder"
  const runtimeLabel =
    runtime.state === "management"
      ? ko
        ? "OMP 관리 전용"
        : "OMP management only"
      : runtime.current
        ? `OMP ${runtime.current.version} · RPC-UI v${runtime.current.protocol}`
        : runtime.state === "checking"
          ? ko
            ? "OMP 확인 중"
            : "Checking OMP"
          : ko
            ? "OMP 연결 안 됨"
            : "OMP disconnected"
  const [transfer, setTransfer] = useState<Awaited<ReturnType<typeof onTransfer>> | "pending">()
  const close = () => {
    setModal(null)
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
    palette: () => setModal("palette"),
    settings: () => setModal("settings"),
    sidebar: () => changeLayout({ left: !layout.left }),
    tools: () => changeLayout({ right: !layout.right }),
    terminal: () => changeLayout({ terminal: !layout.terminal }),
  }
  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (modal) return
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
  const tabs = [
    {
      id: "changes",
      name: ko ? "변경 사항" : "Changes",
      icon: GitCompare,
      hint: ko ? "저장소를 열면 변경 사항을 볼 수 있습니다." : "Open a repository to see changes.",
    },
    {
      id: "files",
      name: ko ? "파일" : "Files",
      icon: FileStack,
      hint: ko ? "프로젝트를 열면 파일을 탐색할 수 있습니다." : "Open a project to browse files.",
    },
    {
      id: "agents",
      name: ko ? "에이전트" : "Agents",
      icon: Bot,
      hint: ko
        ? "세션을 선택하면 해당 세션의 에이전트가 표시됩니다."
        : "Select a session to see its agents.",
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
      aria-pressed={pressed}
      onClick={actions[id]}
    >
      <Icon />
    </button>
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
      <h2>{projects}</h2>
      <ProjectList ko={ko} projects={{ ...projectState, pending: sessions.pending }}>
        {(item) => <SessionList {...sessionList} items={sessionGroups.get(item.projectId) ?? []} />}
      </ProjectList>
      {detached.length > 0 && (
        <>
          <h2>{ko ? "연결이 끊긴 폴더" : "Disconnected folders"}</h2>
          <SessionList {...sessionList} items={detached} />
        </>
      )}
      {sessions.folder !== "active" && !sessions.items.length && (
        <p>{ko ? "표시할 세션이 없습니다." : "No matching sessions."}</p>
      )}
      <button
        type="button"
        className="mt-auto"
        aria-label={names.settings}
        onClick={actions.settings}
      >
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
        <active.icon />
        <p>{active.hint}</p>
      </div>
    </section>
  )
  const terminal = (
    <section aria-label={names.terminal} className="terminal">
      <div className="flex items-center justify-between">
        <h2>{names.terminal}</h2>
        <Close ko={ko} onClose={actions.terminal} />
      </div>
      <p>
        {ko ? "터미널을 시작하려면 프로젝트를 먼저 여세요." : "Open a project to start a terminal."}
      </p>
    </section>
  )
  return (
    <>
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden="true" />
          OMP Desktop
        </div>
        {toggle("sidebar", layout.left, PanelLeft)}
        <div
          className="flex-1 min-w-0 truncate"
          title={view?.workspace.displayPath ?? current?.displayPath}
        >
          {current?.name}
          {current && (
            <span className="ml-3 text-(--muted)">
              {sessions.status?.git.branch ?? view?.workspace.displayPath ?? current.displayPath}
            </span>
          )}
        </div>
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
            {sessions.warning && !sessions.pending && <p role="alert">{sessions.warning}</p>}
            {sessions.pending && !projectState.pending && (
              <p role="status">{ko ? "세션 확인 중…" : "Checking session…"}</p>
            )}
          </div>
          {view ? (
            <SessionView key={view.generation} ko={ko} active={view} />
          ) : (
            <div className={current ? "welcome project-home" : "welcome"}>
              <FolderOpen strokeWidth={1.4} />
              <h1>
                {current?.name ??
                  (ko ? "프로젝트를 열어 시작하세요" : "Open a project to get started")}
              </h1>
              {current ? (
                <>
                  <ProjectPermission
                    ko={ko}
                    projects={{ ...projectState, pending: sessions.pending }}
                  />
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
              <div className="flex gap-3 justify-center flex-wrap">
                {!current && (
                  <button
                    type="button"
                    onClick={projectState.open}
                    disabled={projectState.pending || selection.storageReadOnly}
                  >
                    {open}
                  </button>
                )}
                <button type="button" onClick={() => setModal("runtime")}>
                  {setup}
                </button>
              </div>
              {storageWarning}
              {projectState.error && (
                <p role="alert" className="text-(--error)">
                  {projectState.error}
                </p>
              )}
            </div>
          )}
        </main>
      </Panels>
      <footer className="statusbar">
        <button type="button" onClick={() => setModal("runtime")}>
          <span
            className="dot"
            style={{ color: runtime.state === "ready" ? "var(--success)" : undefined }}
          />
          {runtimeLabel}
        </button>
        <button type="button" onClick={actions.terminal}>
          <SquareTerminal />
          {names.terminal}
        </button>
      </footer>
      {modal === "palette" && (
        <Palette
          ko={ko}
          onClose={close}
          commands={[
            ...(Object.keys(actions) as Action[])
              .filter((id) => id !== "palette")
              .map((id) => ({
                title: names[id],
                shortcut: shortcuts[id],
                run: actions[id],
              })),
            { title: open, run: projectState.open },
            { title: newTask, run: start },
            ...sessions.items
              .filter((item) => item.folder === "active")
              .map((item) => ({
                title: `${sessionTitle(item, ko)} · ${known.get(item.projectId) ?? "—"} · ${item.kind === "local" ? "Local" : "Worktree"} · ${item.sessionId.slice(0, 8)}`,
                run: () => sessions.open(item),
              })),
            ...selection.projects.map((p) => ({
              title: `${p.name} · ${p.displayPath}`,
              run: () => projectState.select(p.projectId),
            })),
            { title: setup, run: () => setModal("runtime") },
            { title: catalog, run: () => setModal("catalog") },
            { title: diagnostics, run: () => setModal("diagnostics") },
          ]}
        />
      )}
      {modal && modal !== "palette" && (
        <Modal title={names.settings} onClose={close} className="settings">
          <div className="flex justify-between items-center mb-4">
            <h1>{names.settings}</h1>
            <Close ko={ko} onClose={close} />
          </div>
          <div className="flex flex-wrap mb-3 gap-1 border-b border-(--line) pb-2">
            <button type="button" aria-pressed={modal === "settings"} onClick={actions.settings}>
              {ko ? "일반" : "General"}
            </button>
            <button
              type="button"
              aria-pressed={modal === "runtime"}
              onClick={() => setModal("runtime")}
            >
              {setup}
            </button>
            <button
              type="button"
              aria-pressed={modal === "catalog"}
              onClick={() => setModal("catalog")}
            >
              {catalog}
            </button>
            <button
              type="button"
              aria-pressed={modal === "diagnostics"}
              onClick={() => setModal("diagnostics")}
            >
              {diagnostics}
            </button>
          </div>
          {modal === "runtime" &&
            (storageWarning || <RuntimeSetup ko={ko} status={runtime} onStatus={setRuntime} />)}
          {modal === "catalog" && (storageWarning || <Catalog ko={ko} />)}
          {modal === "diagnostics" && <Report ko={ko} />}
          {modal === "settings" && (
            <>
              <Preferences ko={ko} settings={settings} onChange={onChange} />
              <div className="mt-4 border-t border-(--line) pt-3 text-sm">
                {(["export", "import"] as const).map((action) => (
                  <button
                    key={action}
                    type="button"
                    disabled={transfer === "pending"}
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
                {transfer &&
                  (transfer in feedback ? (
                    <p role="status">{feedback[transfer as keyof typeof feedback]}</p>
                  ) : (
                    <p role="alert" className="text-(--error)">
                      {transfer === "invalid"
                        ? ko
                          ? "올바른 설정 파일을 선택하세요."
                          : "Select a valid settings file."
                        : ko
                          ? "작업을 마치지 못했습니다. 파일 변경, 새 파일 이름과 권한을 확인하세요."
                          : "Check for file changes, choose a new filename and verify permissions."}
                    </p>
                  ))}
              </div>
            </>
          )}
        </Modal>
      )}
    </>
  )
}
