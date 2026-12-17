import { Terminal } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import { PanelBottomClose, Plus, SlidersHorizontal, X } from "lucide-react"
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import type { Project } from "../shared/runtime"
import type {
  TerminalButtons,
  TerminalEvent,
  TerminalKey,
  TerminalPending,
  TerminalTarget,
} from "../shared/terminal"
import { shellName } from "../shared/terminal"
import { Close, Modal } from "./Palette"
import { bindDisplay } from "./terminal-display"
import "./terminal.css"

const api = window.desktop.terminal
async function result<T>(
  reply: Promise<{ ok: true; data: T } | { ok: false; error: { code: string } }>,
) {
  const value = await reply
  if (!value.ok) throw new Error(value.error.code)
  return value.data
}
function message(code: string, ko: boolean) {
  switch (code) {
    case "stale":
    case "conflict":
      return ko
        ? "탭이나 내용이 바뀌었습니다. 다시 확인하세요."
        : "Tab or contents changed. Review again."
    case "busy":
      return ko
        ? "사용 중입니다. 작업과 종료 확인을 마친 뒤 다시 시도하세요."
        : "Busy. Finish pending work and check closed terminals."
    case "invalid":
      return ko
        ? "이름과 명령은 한 줄로 입력하세요. 인증 정보나 숨은 문자는 지원하지 않습니다."
        : "Use a single line. Credentials and hidden characters are not supported."
    case "unsupported":
    case "notFound":
      return ko
        ? "셸과 시작 폴더를 확인한 뒤 다시 시도하세요."
        : "Check the installed shell and the starting folder, then try again."
    case "denied":
      return ko
        ? "폴더 신뢰와 실제 경로를 다시 확인하세요."
        : "Check folder trust and the actual path."
    default:
      return ko
        ? "터미널과 연결할 수 없습니다. 폴더와 셸을 확인하세요."
        : "Cannot reach the terminal. Check the folder and shell."
  }
}

const fontSize = 14
async function initialSize(deck: HTMLElement) {
  const probe = document.createElement("span")
  probe.textContent = "W".repeat(32)
  probe.className = "terminal-measure"
  probe.style.fontSize = fontSize + "px"
  deck.append(probe)
  try {
    await document.fonts.load(fontSize + "px " + getComputedStyle(probe).fontFamily, "W")
    const { width, height } = probe.getBoundingClientRect()
    const header = deck.querySelector(".term-head")
    if (!header || !deck.clientWidth || !width || !height) throw new Error("stale")
    const available = deck.getBoundingClientRect().bottom - header.getBoundingClientRect().bottom
    return {
      cols: Math.min(500, Math.max(2, Math.floor(((header.clientWidth - 16) * 32) / width))),
      rows: Math.min(300, Math.max(2, Math.floor((available - 44) / Math.ceil(height)))),
    }
  } finally {
    probe.remove()
  }
}

function showCursor(host: HTMLElement, term: Terminal) {
  if (host.hidden || term.hasSelection()) return
  const b = term.buffer.active
  if (b.viewportY !== b.baseY) return
  const area = host.querySelector(".xterm-screen")?.getBoundingClientRect()
  if (!area?.width || !area.height) return
  const rect = host.getBoundingClientRect()
  const dx = area.width / term.cols,
    dy = area.height / term.rows
  const x = area.left - rect.left + Math.min(b.cursorX, term.cols - 1) * dx
  const y = area.top - rect.top + b.cursorY * dy
  host.scrollBy(
    x < 0 ? x : Math.max(0, x + dx - host.clientWidth),
    y < 0 ? y : Math.max(0, y + dy - host.clientHeight),
  )
}

type Shell = { id: string; name: string }
type Tab = {
  key: TerminalKey
  name: string
  path: string
  size: { cols: number; rows: number }
  fixed: boolean
  pending: TerminalEvent[]
  display?: { invalidate: () => void; ready: () => boolean }
  receive?: (data: TerminalEvent) => void
  exit?: Extract<TerminalEvent, { type: "exit" }>
}
type Fail = (e: unknown) => void
function Viewport({
  tab,
  visible,
  ko,
  fail,
}: {
  tab: Tab
  visible: boolean
  ko: boolean
  fail: Fail
}) {
  const wrap = useRef<HTMLDivElement>(null)
  const screen = useRef<Terminal>(null)
  const report = useEffectEvent(fail)
  const send = useEffectEvent((text: string, paste: boolean) => {
    if (visible && !tab.exit)
      void result((paste ? api.paste : api.input)({ ...tab.key, text })).catch(report)
  })
  useLayoutEffect(() => {
    const host = wrap.current
    if (!host) return
    const term = new Terminal({
      ...tab.size,
      fontSize,
      fontFamily: getComputedStyle(host).getPropertyValue("--mono"),
      scrollback: 5000,
      screenReaderMode: true,
      disableStdin: !!tab.exit,
      allowProposedApi: false,
      linkHandler: undefined,
    })
    screen.current = term
    function theme() {
      if (!host) return
      const style = getComputedStyle(host)
      term.options.theme = {
        background: style.backgroundColor,
        foreground: style.color,
        cursor: style.color,
        selectionBackground: style.borderTopColor,
      }
    }
    theme()
    const observer = new MutationObserver(theme)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    })
    const media = matchMedia("(prefers-color-scheme: dark)")
    media.addEventListener("change", theme)
    term.open(host)
    let ack = 0
    const display = bindDisplay(
      term,
      (text) => send(text, false),
      (text) => send(text, true),
      (current) => {
        if (tab.fixed) showCursor(host, term)
        if (current && ack === tab.key.seq) host.ariaBusy = "false"
      },
    )
    tab.display = display
    const geometry = new ResizeObserver(() => {
      display.invalidate()
      if (tab.fixed) showCursor(host, term)
    })
    geometry.observe(host)
    tab.receive = (event) => {
      if (event.type === "exit") {
        display.write("", event.seq, "closed", () => {
          host.ariaBusy = "false"
          term.blur()
        })
        return
      }
      tab.key.seq = event.seq
      tab.key.delivery = event.delivery
      host.ariaBusy = "true"
      display.write(event.text, event.seq, event.delivery, () => {
        if (tab.exit) return
        void result(api.ack({ ...tab.key, seq: event.seq }))
          .then(() => {
            if (event.seq !== tab.key.seq) return
            ack = event.seq
            if (display.ready()) host.ariaBusy = "false"
          })
          .catch((e) => {
            if (!tab.exit) report(e)
          })
      })
    }
    for (const event of tab.pending) tab.receive(event)
    tab.pending = []
    return () => {
      observer.disconnect()
      geometry.disconnect()
      media.removeEventListener("change", theme)
      display.dispose()
      tab.display = undefined
      screen.current = null
      tab.receive = undefined
    }
  }, [tab])
  useLayoutEffect(() => {
    const term = screen.current
    const host = wrap.current
    tab.display?.invalidate()
    if (!host || !term || !visible) return
    if (tab.exit) {
      // xterm drops rows below the last cursor when shrunk. Preserve the finished grid.
      const revealEnd = () => {
        if (!term.hasSelection() && term.buffer.active.viewportY === term.buffer.active.baseY)
          host.scrollTop = host.scrollHeight
      }
      const observer = new ResizeObserver(revealEnd)
      observer.observe(host)
      revealEnd()
      return () => observer.disconnect()
    }
    let disposed = false
    function resizeViewport() {
      if (tab.fixed) return
      if (disposed || !host || !term || !host.clientWidth || !host.clientHeight) return
      const area = host.querySelector(".xterm-screen")?.getBoundingClientRect()
      if (!area?.width || !area.height) return
      const cols = Math.min(
        500,
        Math.max(1, Math.floor(((host.clientWidth - 16) * term.cols) / area.width)),
      )
      const rows = Math.min(
        300,
        Math.max(1, Math.floor((host.clientHeight * term.rows) / area.height)),
      )
      if (cols === term.cols && rows === term.rows) return
      term.resize(cols, rows)
      if (tab.exit) return
      void result(api.resize({ ...tab.key, cols, rows })).catch((e) => {
        if (!disposed) report(e)
      })
    }
    const observer = new ResizeObserver(resizeViewport)

    void result(api.focus(tab.key))
      .then(() => {
        if (disposed) return
        if (!tab.fixed) observer.observe(host)
        resizeViewport()
        term.focus()
      })
      .catch((e) => {
        if (!disposed) report(e)
      })
    return () => {
      disposed = true
      observer.disconnect()
      void result(api.focus(null)).catch(report)
    }
  }, [tab, visible, tab.exit])
  useEffect(() => {
    if (screen.current?.textarea)
      screen.current.textarea.setAttribute(
        "aria-label",
        (ko ? "터미널 입력: " : "Terminal input: ") + tab.name,
      )
  }, [tab.name, ko])
  return (
    <div
      ref={wrap}
      className="terminal-pane"
      data-fixed={tab.fixed || !!tab.exit || undefined}
      hidden={!visible}
      role="tabpanel"
      aria-label={tab.name}
    />
  )
}

type ButtonsProps = {
  tab: Tab
  ko: boolean
  saved: TerminalButtons
  apply: (s: TerminalButtons) => void
  done: () => void
}
function EditCommands({ tab, ko, saved, apply, done }: ButtonsProps) {
  const [id, select] = useState<string>()
  const [title, rename] = useState("")
  const [command, change] = useState("")
  const [problem, setProblem] = useState("")
  const [pending, busy] = useState(false)
  const label = ko ? "터미널 명령" : "Terminal commands"
  async function update(remove: boolean) {
    if (pending) return
    setProblem("")
    busy(true)
    try {
      const current = { ...tab.key, revision: saved.revision }
      apply(
        await result(
          remove && id
            ? api.deleteShortcut({ ...current, shortcutId: id })
            : api.saveShortcut({ ...current, title, command, shortcutId: id }),
        ),
      )
      done()
    } catch (e) {
      if (!(e instanceof Error && e.message === "cancelled"))
        setProblem(message(e instanceof Error ? e.message : "io", ko))
    } finally {
      busy(false)
    }
  }
  return (
    <Modal title={label} className="terminal-commands" onClose={done}>
      <div className="flex items-center justify-between">
        <h1>{label}</h1>
        <Close ko={ko} onClose={done} />
      </div>
      <bdi className="hint select-text">{tab.path}</bdi>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void update(false)
        }}
      >
        {saved.items.length > 0 && (
          <label>
            {ko ? "등록한 버튼" : "Saved button"}
            <select
              value={id ?? ""}
              disabled={pending}
              onChange={(e) => {
                const row = saved.items.find((item) => item.id === e.target.value)
                select(row?.id)
                rename(row?.title ?? "")
                change(row?.command ?? "")
              }}
            >
              <option value="">{ko ? "새 명령" : "New command"}</option>
              {saved.items.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {ko ? "이름" : "Name"}
          <input
            maxLength={100}
            value={title}
            required
            disabled={pending}
            onChange={(e) => rename(e.target.value)}
          />
        </label>
        <label>
          {ko ? "명령" : "Command"}
          <input
            className="font-mono"
            value={command}
            required
            disabled={pending}
            onChange={(e) => change(e.target.value)}
            aria-describedby="command-scope"
          />
        </label>
        <p id="command-scope" className="hint">
          {ko
            ? "이 폴더의 명령을 앱에 평문으로 저장합니다. 암호와 키는 넣지 마세요. 실행할 때마다 확인합니다."
            : "Stored as plain text for this workspace. Exclude passwords and keys. Each run needs confirmation."}
        </p>
        {problem && <p role="alert">{problem}</p>}
        <div className="actions">
          {id && (
            <button
              type="button"
              className="mr-auto"
              disabled={pending}
              onClick={() => void update(true)}
            >
              {ko ? "삭제" : "Delete"}
            </button>
          )}
          <button type="button" onClick={done}>
            {ko ? "취소" : "Cancel"}
          </button>
          <button
            className="primary"
            type="submit"
            disabled={pending || !title.trim() || !command.trim()}
          >
            {ko ? "저장" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export default function TerminalDeck({
  ko,
  target,
  projects,
  visible,
  onHide,
  suspended,
}: {
  ko: boolean
  target?: TerminalTarget
  projects: Project[]
  visible: boolean
  suspended: boolean
  onHide: () => void
}) {
  const [available, setChoices] = useState<
    TerminalTarget & ({ shells: Shell[] } | { error: string })
  >()
  const [shell, choose] = useState("")
  const [pending, lock] = useState(false)
  const [problem, setProblem] = useState("")
  const [pendingTabs, recover] = useState<TerminalPending>([])
  const [commands, setCommands] = useState<TerminalButtons>()
  const [editing, edit] = useState(false)
  const [tabs, render] = useState<Tab[]>([])
  const deck = useRef<HTMLElement>(null)
  const routing = useRef(new Map<string, Tab>())
  useLayoutEffect(() => {
    let removed = false
    for (const [id, tab] of routing.current) {
      if (projects.some((p) => p.trusted && p.projectId === tab.key.projectId)) continue
      routing.current.delete(id)
      removed = true
    }
    if (removed) render((old) => old.filter((t) => routing.current.has(t.key.terminalId)))
  }, [projects])
  const [selected, select] = useState("")
  const projectId = target?.projectId
  const workspaceId = target?.workspaceId
  const menu =
    available && available.projectId === projectId && available.workspaceId === workspaceId
      ? available
      : undefined
  const choices = menu && "shells" in menu ? menu.shells : undefined
  const issue = problem || (menu && "error" in menu && message(menu.error, ko))
  const own = tabs.filter((v) => v.key.workspaceId === workspaceId && v.key.projectId === projectId)
  const current = own.find((tab) => tab.key.terminalId === selected) ?? own.at(-1)
  const active = visible && !suspended && current && !current.exit ? current : undefined
  const key = active?.key
  const title = ko ? "터미널" : "Terminal"
  const fail = useEffectEvent((e: unknown) => {
    const code = e instanceof Error ? e.message : "io"
    if (code !== "cancelled") setProblem(message(code, ko))
  })
  const retry = useRef<() => void>(null)
  useEffect(() => {
    edit(false)
    if (!visible) return
    let generation = 0
    function load() {
      const current = ++generation
      setProblem("")
      setChoices(undefined)
      void result(api.pending())
        .then((items) => {
          if (current === generation) recover(items)
        })
        .catch((e) => {
          if (current === generation) fail(e)
        })
      if (projectId && workspaceId)
        void result(api.target({ projectId, workspaceId }))
          .then(({ shells }) => {
            if (current !== generation) return
            setChoices({ projectId, workspaceId, shells })
            choose((old) => (shells.some((s) => s.id === old) ? old : (shells[0]?.id ?? "")))
          })
          .catch((e) => {
            if (current !== generation) return
            const error = e instanceof Error ? e.message : "io"
            setChoices({ projectId, workspaceId, error })
          })
    }
    retry.current = load
    load()
    return () => {
      generation++
      retry.current = null
    }
  }, [projectId, workspaceId, visible])
  useEffect(() => {
    setCommands(undefined)
    if (!key) return
    let live = true
    void result(api.shortcuts(key))
      .then((buttons) => {
        if (live) setCommands(buttons)
      })
      .catch((e) => {
        if (live) fail(e)
      })
    return () => {
      live = false
    }
  }, [key])
  useLayoutEffect(
    () =>
      api.onOutput((event) => {
        const tab = routing.current.get(event.terminalId)
        if (
          !tab ||
          tab.key.generation !== event.generation ||
          tab.key.projectId !== event.projectId ||
          tab.key.workspaceId !== event.workspaceId ||
          tab.exit
        )
          return
        if (event.type === "exit") {
          tab.exit = event
          if (event.delivery === "pending") void result(api.pending()).then(recover).catch(fail)
        }
        if (tab.receive) tab.receive(event)
        else tab.pending.push(event)
        if (event.type === "exit" || event.delivery === "lost") render((previous) => [...previous])
      }),
    [],
  )
  async function action(run: () => Promise<void>) {
    if (pending) return
    lock(true)
    setProblem("")
    try {
      await run()
    } catch (e) {
      fail(e)
    } finally {
      lock(false)
    }
  }
  async function start() {
    if (!projectId || !workspaceId || !shell) return
    const { ticket, shells, displayPath } = await result(api.target({ projectId, workspaceId }))
    const name = shells.find((candidate) => candidate.id === shell)?.name
    if (!name || !deck.current) throw new Error("notFound")
    const size = await initialSize(deck.current)
    const tab: Tab = {
      key: { ...ticket },
      name,
      size,
      fixed: false,
      path: displayPath,
      pending: [],
    }
    routing.current.set(ticket.terminalId, tab)
    try {
      const opened = await result(api.open({ ...ticket, shellId: shell, ...size }))
      tab.name = opened.name
      tab.fixed = opened.fixed
      render((old) => [...old, tab])
      select(ticket.terminalId)
    } catch (e) {
      routing.current.delete(ticket.terminalId)
      void result(api.pending()).then(recover).catch(fail)
      throw e
    }
  }
  async function close(tab: Tab) {
    if (!tab.exit) await result(api.close(tab.key))
    routing.current.delete(tab.key.terminalId)
    render((old) => old.filter((row) => row !== tab))
  }
  async function recheck(entry: TerminalPending[number]) {
    const { shellId, displayPath, ...request } = entry
    recover(await result(api.recheck(request)))
  }
  // 셸 조회는 기존 탭의 종료·유실 상태를 바꾸거나 콘솔 높이를 줄이지 않는다.
  const shellStatus = !menu
    ? ko
      ? "셸 확인 중…"
      : "Checking shells…"
    : choices?.length === 0
      ? ko
        ? "사용 가능한 셸이 없습니다."
        : "No supported shell was found."
      : ""
  const status = !target
    ? ko
      ? "먼저 프로젝트 폴더를 열어 신뢰를 확인하세요."
      : "Open and trust a project folder first."
    : !current
      ? shellStatus ||
        (ko ? "셸을 선택하고 새 터미널을 여세요." : "Choose a shell and open a new terminal.")
      : current.exit
        ? current.exit.delivery === "pending"
          ? ko
            ? "종료 확인이 필요합니다."
            : "Check that this terminal has closed."
          : current.exit.code !== undefined
            ? (ko ? "셸 종료 · 코드 " : "Shell exited · code ") + current.exit.code
            : ko
              ? "터미널 연결이 끊겼습니다."
              : "Terminal disconnected."
        : current.key.delivery === "lost"
          ? ko
            ? "일부 출력이 누락됐습니다."
            : "Some output was lost."
          : current.fixed
            ? (ko ? "고정 · " : "Fixed · ") +
              current.size.cols +
              " × " +
              current.size.rows +
              (ko ? " · 크기 변경은 새 탭에서" : " · Open a new tab to resize")
            : ""
  const hide = ko ? "터미널 숨기기" : "Hide terminal"
  const add = ko ? "새 터미널" : "New terminal"
  const manage = ko ? "명령 관리" : "Manage commands"
  const remove = ko ? "탭 닫기" : "Close tab"
  return (
    <section ref={deck} className="term-deck" aria-label={title}>
      <div className="term-head">
        {!own.length ? (
          <h2>{title}</h2>
        ) : (
          <div className="term-tabs" role="tablist" aria-label={title}>
            {own.map((tab, index) => (
              <button
                type="button"
                role="tab"
                aria-selected={current === tab}
                key={tab.key.terminalId}
                title={tab.name + " · " + tab.path}
                tabIndex={current === tab ? 0 : -1}
                onClick={() => select(tab.key.terminalId)}
                onKeyDown={(event) => {
                  const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0
                  if (!offset) return
                  event.preventDefault()
                  const sibling = own[(index + offset + own.length) % own.length]
                  if (sibling) select(sibling.key.terminalId)
                }}
              >
                <span className="truncate">{tab.name}</span>
              </button>
            ))}
          </div>
        )}
        {target && (
          <>
            {current && shellStatus && (
              <span aria-live="polite" className="truncate">
                {shellStatus}
              </span>
            )}
            {choices?.length ? (
              <select
                aria-label={ko ? "셸" : "Shell"}
                title={choices?.find((item) => item.id === shell)?.name}
                value={shell}
                onChange={(e) => choose(e.target.value)}
                disabled={pending}
              >
                {choices?.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            ) : null}
            <button
              type="button"
              className="icon-button"
              aria-label={add}
              title={add}
              disabled={!shell || !choices?.length || pending || !!pendingTabs.length}
              onClick={() => void action(start)}
            >
              <Plus />
            </button>
          </>
        )}
        {active && commands && (
          <button
            type="button"
            className="icon-button"
            title={manage}
            aria-label={manage}
            disabled={pending}
            onClick={() => edit(true)}
          >
            <SlidersHorizontal />
          </button>
        )}
        {current && (
          <button
            type="button"
            className="icon-button"
            title={remove}
            aria-label={remove}
            disabled={pending}
            onClick={() => void action(() => close(current))}
          >
            <X />
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          title={hide}
          aria-label={hide}
          onClick={onHide}
        >
          <PanelBottomClose />
        </button>
      </div>
      {active && commands && commands.items.length > 0 && (
        <div className="term-tools">
          {commands.items.map((row) => (
            <button
              key={row.id}
              type="button"
              title={row.command}
              disabled={pending || active.key.delivery === "lost"}
              onClick={() =>
                void action(async () => {
                  if (!active.display?.ready()) throw new Error("stale")
                  await result(
                    api.shortcut({
                      ...active.key,
                      revision: commands.revision,
                      shortcutId: row.id,
                    }),
                  )
                })
              }
            >
              {row.title}
            </button>
          ))}
        </div>
      )}
      {pendingTabs.map((row) => (
        <div key={row.terminalId} className="term-status term-pending" role="alert">
          <span>
            {ko ? "종료 여부를 확인하세요." : "Check whether the terminal closed."}{" "}
            {shellName(row.shellId)} · <bdi className="select-text">{row.displayPath}</bdi>
          </span>
          <button
            type="button"
            className="secondary"
            disabled={pending}
            onClick={() => void action(() => recheck(row))}
          >
            {ko ? "다시 확인" : "Recheck"}
          </button>
        </div>
      ))}
      {issue && (
        <div className="term-status" role="alert">
          <span>{issue}</span>
          <button type="button" onClick={() => retry.current?.()}>
            {ko ? "다시 확인" : "Recheck"}
          </button>
        </div>
      )}
      {status && (!issue || current) && (
        <div className="term-status" role="status">
          {status}
        </div>
      )}
      {tabs.map((t) => (
        <Viewport
          key={t.key.terminalId}
          visible={current === t && visible && !suspended}
          tab={t}
          ko={ko}
          fail={fail}
        />
      ))}
      {editing && active && commands && (
        <EditCommands
          key={active.key.terminalId}
          tab={active}
          ko={ko}
          saved={commands}
          apply={setCommands}
          done={() => edit(false)}
        />
      )}
    </section>
  )
}
