import {
  Bot,
  FileStack,
  FolderOpen,
  GitCompare,
  PanelLeft,
  PanelRight,
  Search,
  Settings2,
  SquareTerminal,
} from "lucide-react"
import { useEffect, useEffectEvent, useState } from "react"
import type { Action, Layout, Settings } from "../shared/settings"
import { Close, Modal, Palette } from "./Palette"
import { Panels } from "./Panels"
import { actionNames, binding, Preferences } from "./Preferences"

export function Workspace({
  settings,
  ko,
  onChange,
}: {
  settings: Settings
  ko: boolean
  onChange: (patch: Partial<Settings>) => void
}) {
  const { layout, shortcuts } = settings
  const [modal, setModal] = useState<"palette" | "settings" | null>(null)
  const close = () => setModal(null)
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
      <button type="button" aria-label={search} onClick={actions.palette}>
        <Search />
        {search}
        <kbd>{shortcuts.palette}</kbd>
      </button>
      <h2>{projects}</h2>
      <p>{ko ? "열린 프로젝트가 없습니다." : "No open projects."}</p>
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
        <div className="flex-1" />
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
        <main className="conversation">
          <div className="welcome">
            <FolderOpen strokeWidth={1.4} />
            <h1>{ko ? "프로젝트를 열어 시작하세요" : "Open a project to get started"}</h1>
            <p>
              {ko
                ? "작업할 폴더를 선택하면 이곳에서 OMP와 대화할 수 있습니다."
                : "Choose a folder to start a conversation with OMP here."}
            </p>
            <button type="button" onClick={actions.palette}>
              <Search />
              {names.palette}
              <kbd>{shortcuts.palette}</kbd>
            </button>
          </div>
        </main>
      </Panels>
      <footer className="statusbar">
        <span>
          <span className="dot" />
          {ko ? "OMP 연결 안 됨" : "OMP disconnected"}
        </span>
        <button type="button" onClick={actions.terminal}>
          <SquareTerminal />
          {names.terminal}
        </button>
      </footer>
      {modal === "palette" && (
        <Palette
          ko={ko}
          onClose={close}
          commands={(Object.keys(actions) as Action[])
            .filter((id) => id !== "palette")
            .map((id) => ({
              title: names[id],
              shortcut: shortcuts[id],
              run: actions[id],
            }))}
        />
      )}
      {modal === "settings" && (
        <Modal title={names.settings} onClose={close} className="settings">
          <div className="flex justify-between items-center mb-4">
            <h1>{names.settings}</h1>
            <Close ko={ko} onClose={close} />
          </div>
          <Preferences ko={ko} settings={settings} onChange={onChange} />
        </Modal>
      )}
    </>
  )
}
