import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { app, type BrowserWindow } from "electron"
import {
  terminalApi as api,
  type TerminalEvent,
  type TerminalKey,
  type TerminalPending,
  type TerminalTarget,
  terminalChannel,
} from "../../shared/terminal"
import { confirm } from "../dialogs"
import { type bindWindow, DesktopError } from "../ipc"
import type { Projects } from "../projects"
import { Worktrees } from "../worktrees"
import { released } from "./guardian"
import { Leases } from "./leases"
import { shells } from "./shells"
import { Shortcuts } from "./shortcuts"
import { startTab, type Tab } from "./tab"

declare const __TERMINAL_JOB_SHA256__: string

type Owner = {
  key: TerminalKey
  path: string
  name: string
  tab: Tab
  ack: number
  fixed: boolean
  closing: boolean
}
function stale(): never {
  throw new DesktopError("stale")
}
function same(a: TerminalKey, b: TerminalKey) {
  return (
    a.projectId === b.projectId &&
    a.workspaceId === b.workspaceId &&
    a.terminalId === b.terminalId &&
    a.generation === b.generation
  )
}
function closingText(ko: boolean) {
  return ko
    ? "탭에서 연 명령과 하위 앱도 끝날 수 있습니다. 외부 서비스와 WSL 배포판은 종료하지 않습니다."
    : "Commands and apps launched in these tabs may also close. External services and WSL distributions are not stopped."
}

export class Terminals {
  private readonly trees: Worktrees
  private readonly leases: Leases
  private readonly shortcuts: Shortcuts
  private readonly helper = {
    path: join(app.isPackaged ? process.resourcesPath : __dirname, "terminal", "terminal-job.exe"),
    sha256: __TERMINAL_JOB_SHA256__,
  }
  private tabs = new Map<string, Owner>()
  private focused?: Owner
  private serial = 0
  private revision = 0
  private ticket?: {
    key: TerminalKey
    path: string
    expires: number
    choices: Awaited<ReturnType<typeof shells>>
    revision: number
  }
  private opening = false
  private closing = false
  private budget = 131072
  private last = performance.now()
  constructor(
    private win: BrowserWindow,
    private db: DatabaseSync,
    private projects: Projects,
    private korean: () => boolean,
  ) {
    this.trees = new Worktrees(db, projects)
    this.leases = new Leases(db)
    this.shortcuts = new Shortcuts(db)
    const disconnect = () => {
      this.ticket = undefined
      this.focused = undefined
      for (const owner of this.tabs.values()) void owner.tab.close()
    }
    win.webContents.on("render-process-gone", disconnect)
    win.webContents.on("did-start-navigation", (_e, _url, sameDocument, main) => {
      if (main && !sameDocument) disconnect()
    })
  }
  get active() {
    return this.tabs.size > 0 || this.opening
  }
  get locked() {
    return this.active || !!this.db.prepare("SELECT 1 FROM terminalLeases LIMIT 1").get()
  }
  private verify(w: TerminalTarget) {
    const work = this.trees.require(w.projectId, w.workspaceId)
    const row = this.db
      .prepare(
        "SELECT selectedProjectId AS p,s.workspaceId AS w FROM appState a LEFT JOIN sessions s ON a.selectedSessionId=s.id WHERE a.id=1",
      )
      .get()
    if (
      row?.p !== w.projectId ||
      (row.w ?? this.projects.require(w.projectId).workspaceId) !== w.workspaceId
    )
      stale()
    return work.displayPath
  }
  private visible() {
    if (
      this.win.isDestroyed() ||
      !this.win.isVisible() ||
      this.win.isMinimized() ||
      !this.win.isEnabled() ||
      this.closing
    )
      throw new DesktopError("busy")
  }
  private require(key: TerminalKey, foreground = true) {
    const item = this.tabs.get(key.terminalId)
    if (!item || !same(item.key, key) || item.closing || key.seq > item.key.seq) stale()
    if (foreground) {
      this.visible()
      if (this.focused !== item || this.verify(key) !== item.path) stale()
    }
    return item
  }
  private exact(key: TerminalKey) {
    const item = this.require(key)
    if (
      item.ack !== key.seq ||
      item.key.seq !== key.seq ||
      key.delivery !== "ok" ||
      item.key.delivery !== "ok"
    )
      stale()
    return item
  }
  private emit(event: TerminalEvent) {
    if (this.win.isDestroyed() || this.win.webContents.isDestroyed())
      throw new DesktopError("disconnected")
    this.win.webContents.send(terminalChannel, event)
  }
  private pending(): TerminalPending {
    return this.leases
      .pending()
      .filter((t) => !this.tabs.has(t.terminalId))
      .map(({ terminalId, workspaceId, generation, shellId }) => {
        const row = this.db
          .prepare("SELECT projectId,displayPath FROM workspaces WHERE id=?")
          .get(workspaceId)
        if (typeof row?.projectId !== "string" || typeof row.displayPath !== "string")
          throw new DesktopError("io")
        return {
          projectId: row.projectId,
          workspaceId,
          displayPath: row.displayPath,
          terminalId,
          generation,
          shellId,
          delivery: "pending" as const,
          seq: 0,
        }
      })
  }
  private async target(w: TerminalTarget) {
    const path = this.verify(w)
    const key = {
      ...w,
      terminalId: randomUUID(),
      generation: randomUUID(),
      seq: 0 as const,
      delivery: "ok" as const,
    }
    const entry = {
      key,
      path,
      expires: performance.now() + 60000,
      choices: [] as Awaited<ReturnType<typeof shells>>,
      revision: this.projects.require(w.projectId).revision,
    }
    this.ticket = entry
    entry.choices = await shells()
    if (this.ticket !== entry || this.verify(w) !== path) stale()
    return { ticket: key, displayPath: path, shells: entry.choices }
  }
  private async open(input: TerminalKey & { shellId: string; cols: number; rows: number }) {
    if (this.opening || this.tabs.size >= 12 || this.pending().length)
      throw new DesktopError("busy")
    const ticket = this.ticket
    if (!ticket || !same(ticket.key, input) || performance.now() > ticket.expires) stale()
    const { key, path, revision } = ticket
    const { cols, rows, shellId } = input
    const choice = ticket.choices.find((c) => c.id === shellId)
    if (!choice) stale()
    // Git Bash가 ConPTY 크기 변경 뒤 첫 입력을 버릴 수 있다. WSL도 확인 전에는 고정한다.
    const fixed = shellId === "git-bash" || shellId.startsWith("wsl:")
    this.ticket = undefined
    this.opening = true
    const check = () => {
      if (
        this.closing ||
        this.verify(key) !== path ||
        this.projects.require(key.projectId).revision !== revision
      )
        stale()
    }
    try {
      this.visible()
      check()
      const ko = this.korean()
      await confirm(this.win, ko, {
        title: ko ? "터미널을 열까요?" : "Open terminal?",
        fields: [
          { label: ko ? "셸" : "Shell", value: choice.name },
          { label: ko ? "시작 폴더" : "Starting folder", value: path, code: true },
        ],
        notice:
          (ko
            ? "현재 사용자 권한으로 이 폴더 밖에도 접근합니다. 탭이나 앱을 닫으면 하위 명령과 앱도 끝날 수 있습니다."
            : "Runs with your user permissions, including outside this folder. Closing the tab or app may end commands and child apps.") +
          (shellId.startsWith("wsl:")
            ? ko
              ? " WSL 배포판과 systemd 서비스가 시작되어 계속 실행될 수 있습니다."
              : " WSL and its systemd services may start and keep running."
            : "") +
          (fixed
            ? ko
              ? " 첫 키가 누락되는 것을 막기 위해 시작 크기를 유지합니다. 좁아지면 스크롤하세요."
              : " To avoid losing keystrokes, the terminal keeps its starting size. Scroll in smaller windows."
            : ""),
        action: ko ? "터미널 열기" : "Open terminal",
      })
      check()
      if (this.ticket || this.pending().length) stale()
      const lease = this.leases.open(key.workspaceId, key.terminalId, key.generation, shellId)
      const tab = startTab({
        lease,
        leases: this.leases,
        helper: this.helper,
        cwd: path,
        cols,
        rows,
        check,
        data: ({ text, seq, delivery }) => {
          if (owner.closing) return
          this.trees.require(key.projectId, key.workspaceId)
          key.seq = seq
          if (delivery === "lost") key.delivery = "lost"
          this.emit({ ...key, type: "data", text })
        },
      })
      const owner: Owner = {
        key,
        path,
        tab,
        name: `${choice.name} · ${++this.serial}`,
        fixed,
        ack: 0,
        closing: false,
      }
      this.tabs.set(key.terminalId, owner)
      void tab.ended.then((result) => {
        if (this.focused === owner) this.focused = undefined
        this.tabs.delete(key.terminalId)
        if (!this.win.isDestroyed() && !this.win.webContents.isDestroyed())
          this.emit({
            ...key,
            type: "exit",
            seq: key.seq + 1,
            delivery: !result.released
              ? "pending"
              : result.clean || owner.closing
                ? "closed"
                : "lost",
            code: result.code,
          })
      })
      await tab.ready
      return { name: owner.name, fixed }
    } finally {
      this.opening = false
    }
  }
  private write(item: Owner, text: string) {
    const now = performance.now()
    this.budget = Math.min(131072, this.budget + (now - this.last) * 65.536)
    this.last = now
    const cost = Math.max(text.length, 256)
    if (this.budget < cost) throw new DesktopError("busy")
    this.budget -= cost
    item.tab.send({ type: "input", text })
    this.revision++
    return null
  }
  private async authorize(
    input: TerminalKey,
    command: { text: string } | { revision: string; shortcutId: string },
  ) {
    const item = this.exact(input)
    const revision = this.revision
    const shortcut = "shortcutId" in command
    const value = shortcut
      ? this.shortcuts.lookup(input.workspaceId, command.revision, command.shortcutId).command
      : command.text.replace(/\r\n?|\n/g, "\r")
    const ko = this.korean()
    await confirm(this.win, ko, {
      title: shortcut
        ? ko
          ? "명령을 실행할까요?"
          : "Run command?"
        : ko
          ? "터미널에 붙여넣을까요?"
          : "Paste into terminal?",
      fields: [
        { label: ko ? "탭" : "Tab", value: item.name },
        { label: ko ? "시작 폴더" : "Starting folder", value: item.path, code: true },
        {
          label: shortcut ? (ko ? "명령" : "Command") : ko ? "붙여넣을 내용" : "Text to paste",
          value,
          code: shortcut ? true : "terminal-input",
        },
      ],
      notice: ko
        ? "현재 프로그램과 폴더가 시작할 때와 다를 수 있습니다. 입력 중인 내용에 이어지며 줄바꿈마다 명령이 실행될 수 있습니다."
        : "The current program and folder may have changed. Text follows existing input. Each line break can run a command.",
      action: shortcut ? (ko ? "실행" : "Run") : ko ? "붙여넣기" : "Paste",
    })
    if (revision !== this.revision || this.exact(input) !== item) stale()
    if (
      shortcut &&
      this.shortcuts.lookup(input.workspaceId, command.revision, command.shortcutId).command !==
        value
    )
      stale()
    return this.write(item, shortcut ? `${value}\r` : value)
  }
  private async finish(owners: Owner[]) {
    for (const item of owners) item.closing = true
    const results = await Promise.all(owners.map((item) => item.tab.close("confirmed")))
    if (results.some((r) => !r.released)) throw new DesktopError("busy")
  }
  async shutdown(projectId?: string, one?: Owner) {
    if (this.opening || this.closing) throw new DesktopError("busy")
    const items = one
      ? [one]
      : Array.from(this.tabs.values()).filter((t) => !projectId || projectId === t.key.projectId)
    if (!items.length) return
    this.closing = true
    try {
      const ko = this.korean()
      await confirm(this.win, ko, {
        title: one
          ? ko
            ? "터미널을 닫을까요?"
            : "Close terminal?"
          : ko
            ? "실행 중인 터미널을 닫을까요?"
            : "Close running terminals?",
        fields: items.map((t) => ({ label: t.name, value: t.path, code: true })),
        notice: closingText(ko),
        action: one ? (ko ? "탭 닫기" : "Close tab") : ko ? "터미널 닫기" : "Close terminals",
        destructive: true,
      })
      await this.finish(items)
    } finally {
      this.closing = false
    }
  }
  bind(handle: ReturnType<typeof bindWindow>) {
    handle(api.target, (w) => this.target(w))
    handle(api.open, (w) => this.open(w))
    handle(api.focus, (key) => {
      this.revision++
      this.focused = undefined
      if (key) {
        const item = this.require(key, false)
        if (this.verify(key) !== item.path) stale()
        this.focused = item
      }
      return null
    })
    handle(api.input, (key) => {
      const item = this.require(key)
      if (!this.win.isFocused()) throw new DesktopError("denied")
      return this.write(item, key.text)
    })
    handle(api.paste, (key) => this.authorize(key, key))
    handle(api.shortcut, (key) => this.authorize(key, key))
    handle(api.resize, (key) => {
      const item = this.require(key)
      if (item.fixed) throw new DesktopError("unsupported")
      item.tab.send({ type: "resize", cols: key.cols, rows: key.rows })
      this.revision++
      return null
    })
    handle(api.ack, (key) => {
      const item = this.require(key, false)
      item.tab.send({ type: "ack", seq: key.seq })
      item.ack = key.seq
      return null
    })
    handle(api.close, async (key) => {
      const item = this.require(key)
      await this.shutdown(undefined, item)
      return null
    })
    handle(api.pending, () => this.pending())
    handle(api.recheck, async (key) => {
      if (
        !this.pending().some(
          (entry) =>
            entry.terminalId === key.terminalId &&
            entry.projectId === key.projectId &&
            entry.workspaceId === key.workspaceId &&
            entry.generation === key.generation,
        )
      )
        stale()
      const lease = this.leases
        .pending()
        .find((v) => v.terminalId === key.terminalId && v.generation === key.generation)
      if (!lease || this.tabs.has(lease.terminalId)) stale()
      if (!(await released(this.helper, lease.jobKey, lease.proof))) throw new DesktopError("busy")
      this.leases.clear(lease)
      return this.pending()
    })
    handle(api.shortcuts, (key) => {
      this.require(key)
      return this.shortcuts.list(key.workspaceId)
    })
    handle(api.saveShortcut, (key) => {
      this.require(key)
      this.shortcuts.save(key.workspaceId, key.revision, key.title, key.command, key.shortcutId)
      return this.shortcuts.list(key.workspaceId)
    })
    handle(api.deleteShortcut, async (key) => {
      const item = this.require(key)
      const row = this.shortcuts.lookup(key.workspaceId, key.revision, key.shortcutId)
      const ko = this.korean()
      await confirm(this.win, ko, {
        title: ko ? "명령 버튼을 삭제할까요?" : "Delete command button?",
        fields: [
          { label: row.title, value: row.command, code: true },
          { label: ko ? "작업 위치" : "Workspace", value: item.path, code: true },
        ],
        action: ko ? "삭제" : "Delete",
        destructive: true,
      })
      if (this.require(key) !== item) stale()
      this.shortcuts.remove(key.workspaceId, key.revision, key.shortcutId)
      return this.shortcuts.list(key.workspaceId)
    })
  }
}
