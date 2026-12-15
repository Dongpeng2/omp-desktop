import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { app, BrowserWindow, ipcMain, Menu, nativeTheme, screen, session } from "electron"
import { chatApi } from "../shared/chat"
import { filesApi } from "../shared/files"
import { appApi, type QuitBlocked } from "../shared/ipc"
import { rulesApi } from "../shared/rules"
import { runtimeApi } from "../shared/runtime-api"
import { sessionApi } from "../shared/session"
import { terminalApi } from "../shared/terminal"
import { usageApi } from "../shared/usage"
import { background } from "./background"
import { openDatabase } from "./database"
import { Diagnostics } from "./diagnostics"
import { bindDialogs, korean } from "./dialogs"
import { bindWindow, DesktopError } from "./ipc"
import { delivery } from "./notifications/delivery"
import { Preferences } from "./preferences"
import { bindProjects } from "./project-actions"
import { Projects } from "./projects"
import { bindReports } from "./report"
import { Runtime } from "./runtime"
import { Sessions } from "./sessions"
import { Terminals } from "./terminal/terminals"
import { transfer } from "./transfer"
import { bindUpdates } from "./updates"
import { launch } from "./updates/launch"
import { copySlot } from "./updates/slot"

function createWindow(userData: string, boot?: ReturnType<typeof launch>) {
  Menu.setApplicationMenu(null)
  const checking = boot?.mode === "check"
  const shared = boot?.profile ?? userData
  const diagnostics = new Diagnostics(shared)
  const preferences = new Preferences(join(userData, "settings.json"), (channel) =>
    updates.desktop.channelChanged(channel),
  )
  const ko = () => korean(preferences.current.settings)
  if (preferences.current.readOnly) diagnostics.record("io", "settings")
  let db: ReturnType<typeof openDatabase> | undefined
  try {
    db = openDatabase(userData)
  } catch {
    diagnostics.record("io", "storage")
  }
  if (checking && (!db || preferences.current.readOnly)) throw new DesktopError("io")
  const { bounds } = preferences.current.settings.layout
  const area = (bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()).workArea
  const width = Math.min(area.width, Math.max(640, bounds?.width ?? 1536))
  const height = Math.min(area.height, Math.max(440, bounds?.height ?? 960))
  const win = new BrowserWindow({
    show: !checking,
    width,
    height,
    ...(bounds && {
      x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
    }),
    minWidth: 640,
    minHeight: 440,
    titleBarStyle: "hidden",
    titleBarOverlay: { height: 49 },
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      backgroundThrottling: !checking,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  })
  bindDialogs(win, () => preferences.current.settings.theme)
  const local = pathToFileURL(join(__dirname, "../renderer/index.html")).href
  const url = import.meta.env.DEV ? new URL(process.env.ELECTRON_RENDERER_URL ?? local).href : local
  function updateFrame() {
    const { theme } = preferences.current.settings
    const dark = theme === "system" ? nativeTheme.shouldUseDarkColors : theme === "dark"
    win.setTitleBarOverlay({
      color: dark ? "#151a23" : "#f6f8fa",
      symbolColor: dark ? "#f0f2f5" : "#1a222b",
    })
  }
  updateFrame()
  nativeTheme.on("updated", updateFrame)
  win.once("closed", () => nativeTheme.removeListener("updated", updateFrame))
  let pending = 0
  let reads = 0
  let drained: ((clean: boolean) => void) | undefined
  let freezing = false
  let reserved = false
  let restart = false
  let approved = false
  let closing = false
  function ready() {
    if (
      !db ||
      preferences.current.readOnly ||
      win.isDestroyed() ||
      win.webContents.isDestroyed() ||
      win.webContents.mainFrame.url !== url ||
      pending !== 1 ||
      runtime.active ||
      terminals?.active ||
      closing ||
      win.getChildWindows().length
    )
      throw new DesktopError("busy")
    sessions?.requireUpdate()
  }
  const distribution = checking
    ? undefined
    : boot?.distribution(
        ready,
        async () => {
          ready()
          freezing = true
          let thaw: (() => void) | undefined
          const cancel = () => {
            reserved = false
            freezing = false
            thaw?.()
          }
          try {
            thaw = await sessions?.freeze()
            ready()
            reserved = true
            freezing = false
            await runtime.exclusive(() => runtime.release())
            if (runtime.pids.length) throw new DesktopError("busy")
            ready()
            const { revision, settings } = preferences.current
            if (
              preferences.update(revision, {
                layout: { ...settings.layout, bounds: win.getNormalBounds() },
              })
            )
              throw new DesktopError("io")
            return cancel
          } catch (error) {
            cancel()
            throw error
          }
        },
        () => {
          if (
            win.isDestroyed() ||
            win.webContents.isDestroyed() ||
            win.webContents.mainFrame.url !== url
          )
            throw new DesktopError("cancelled")
          restart = true
          win.close()
        },
      )
  const handle = bindWindow(
    win,
    url,
    (code, op) => {
      diagnostics.record(
        code,
        op.startsWith("session:") || op.startsWith("chat:")
          ? "chat"
          : op.startsWith("project:")
            ? "project"
            : op.startsWith("runtime:")
              ? "runtime"
              : "settings",
      )
    },
    (channel) => {
      if (
        reserved ||
        ((freezing || closing) &&
          channel !== chatApi.flushed.channel &&
          channel !== sessionApi.draft.channel) ||
        (checking && channel !== appApi.snapshot.channel)
      )
        throw new DesktopError("busy")
      if (
        ((channel === filesApi.read.channel ||
          channel === filesApi.review.channel ||
          channel === rulesApi.apply.channel ||
          channel === rulesApi.create.channel) &&
          (runtime.active || closing || win.getChildWindows().length > 0)) ||
        (channel === runtimeApi.install.channel && terminals?.locked) ||
        (channel === terminalApi.open.channel && (runtime.active || closing))
      )
        throw new DesktopError("busy")
      const read =
        channel === usageApi.live.channel ||
        channel === usageApi.report.channel ||
        channel === sessionApi.history.channel ||
        channel === chatApi.view.channel
      pending++
      if (read) reads++
      else drained?.(false)
      return () => {
        if (read) reads--
        if (--pending === 0) drained?.(true)
      }
    },
  )
  const updates = bindUpdates(
    win,
    url,
    handle,
    ko,
    preferences,
    app.getVersion(),
    checking ? undefined : shared,
    distribution,
  )
  const runtime = new Runtime(win, db, shared, ko, updates.omp)
  const projects = db ? new Projects(db) : undefined
  const terminals = db && projects ? new Terminals(win, db, projects, ko) : undefined
  terminals?.bind(handle)
  const sessions =
    db && projects ? new Sessions(win, db, projects, runtime, ko, userData) : undefined
  runtime.bind(handle, sessions)
  sessions?.bind(handle)
  bindProjects(handle, win, db, projects, runtime, ko, sessions, terminals)
  bindReports(handle, win, diagnostics, runtime, ko)
  win.once("closed", () => db?.close())
  let refreshNotifications: (() => void) | undefined
  handle(appApi.snapshot, () => preferences.current)
  handle(appApi.settingsTransfer, async ({ action, revision }) => {
    const result = await transfer(win, preferences, action, revision)
    if (result.applied) {
      updateFrame()
      refreshNotifications?.()
    }
    return result
  })
  handle(appApi.preferences, ({ revision, patch }) => {
    const code = preferences.update(revision, patch)
    if (code) throw new DesktopError(code)
    if (patch.theme) updateFrame()
    if (patch.locale || patch.notifications) refreshNotifications?.()
    return preferences.current
  })
  if (!checking) {
    const tray = background(
      win,
      ko,
      boot?.mainWindow,
      sessions
        ? (id) => {
            if (
              approved ||
              closing ||
              reserved ||
              freezing ||
              win.webContents.isDestroyed() ||
              win.webContents.mainFrame.url !== url
            )
              return
            win.webContents.send("notifications:open-inbox", id)
          }
        : undefined,
      sessions ? boot?.notificationRoute : undefined,
    )
    if (sessions) {
      tray.count(sessions.unread)
      sessions.onNotifications = (count, id, owner) => {
        tray.count(count)
        if (!tray.notices) return
        if (!owner) {
          tray.notices.clear(id)
          return
        }
        const { settings, readOnly } = preferences.current
        if (
          readOnly ||
          !settings.notifications.desktop ||
          approved ||
          closing ||
          reserved ||
          freezing ||
          win.webContents.mainFrame.url !== url
        )
          return
        if (win.getChildWindows().some((child) => child.isModal() && child.isVisible())) return
        try {
          const item = sessions.notificationSource(id, owner)
          if (!item) return
          const foreground =
            item.selected && win.isVisible() && win.isFocused() && !win.isMinimized()
          const options = delivery(item, settings.notifications, foreground, ko())
          if (options) tray.notices.show(id, options)
        } catch {
          // OS restrictions must not change the committed request or its read receipt.
          diagnostics.record("io", "chat")
        }
      }
      refreshNotifications = () => {
        tray.count(sessions.unread)
        if (!preferences.current.settings.notifications.desktop) tray.notices?.clear()
      }
    }
    function warn(reason: QuitBlocked) {
      if (
        win.isDestroyed() ||
        (reserved && restart) ||
        win.webContents.isDestroyed() ||
        win.webContents.mainFrame.url !== url
      )
        return
      tray.reveal()
      win.webContents.send("app:quit-blocked", reason)
    }
    win.on("close", (event) => {
      if (event.defaultPrevented) return
      if (approved || (reserved && restart)) {
        tray.unmark()
        return
      }
      event.preventDefault()
      if (!closing && !reserved && !freezing) tray.hide()
    })
    const beforeQuit = (event: Electron.Event) => {
      if (approved || (reserved && restart) || win.isDestroyed()) return
      event.preventDefault()
      if (closing || reserved || freezing) return
      tray.reveal()
      if (win.getChildWindows().length) return
      closing = true
      void quit()
    }
    async function quit() {
      let resume: (() => void) | undefined
      let warning: QuitBlocked | undefined
      try {
        // A completed turn can still be fetching its history and usage counters.
        if (pending && pending === reads) {
          const done = Promise.withResolvers<boolean>()
          drained = done.resolve
          const timer = setTimeout(done.resolve, 10_000, false)
          try {
            if (!(await done.promise)) throw new DesktopError("busy")
          } finally {
            clearTimeout(timer)
            drained = undefined
          }
        }
        await runtime.idle
        if (
          pending ||
          runtime.active ||
          reserved ||
          freezing ||
          win.isDestroyed() ||
          win.getChildWindows().length
        )
          throw new DesktopError("busy")
        resume = await runtime.exclusive(async () => {
          if (sessions) return sessions.beforeClose(terminals && (() => terminals.shutdown()))
          await runtime.release()
        })
        if (runtime.pids.length || pending) throw new DesktopError("busy")
        const { settings, revision, readOnly } = preferences.current
        if (
          !readOnly &&
          preferences.update(revision, {
            layout: { ...settings.layout, bounds: win.getNormalBounds() },
          })
        ) {
          warning = "save"
          diagnostics.record("io", "settings")
          return
        }
        approved = true
        app.quit()
      } catch (error) {
        if (!(error instanceof DesktopError && error.code === "cancelled")) {
          warning = "busy"
          diagnostics.record("disconnected", "chat")
        }
      } finally {
        if (!approved) resume?.()
        closing = false
        if (warning) warn(warning)
      }
    }
    app.on("before-quit", beforeQuit)
    win.once("closed", () => app.off("before-quit", beforeQuit))
    win.on("query-session-end", (event) => {
      if (approved || (reserved && restart)) return
      if (
        !closing &&
        !freezing &&
        !reserved &&
        !pending &&
        !sessions?.needsFlush &&
        !terminals?.active &&
        !runtime.active &&
        !runtime.pids.length
      )
        return
      event.preventDefault()
      warn("system")
    })
  }
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  )
  session.defaultSession.on("will-download", (event) => event.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  win.webContents.on("will-navigate", (event) => event.preventDefault())
  win.webContents.on("will-frame-navigate", (event) => event.preventDefault())
  win.webContents.on("will-attach-webview", (event) => event.preventDefault())

  if (boot) {
    const painted = (event: Electron.IpcMainEvent) => {
      if (
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame?.url !== url
      )
        return
      ipcMain.off("startup:painted", painted)
      boot.ready()
      if (checking) win.close()
    }
    ipcMain.on("startup:painted", painted)
    win.once("closed", () => ipcMain.off("startup:painted", painted))
    app.once("will-quit", boot.finish)
  }
  return win.loadURL(url)
}

async function main() {
  // Windows can classify a visible window as occluded before its first compositor frame.
  if (process.platform === "win32")
    app.commandLine.appendSwitch("disable-backgrounding-occluded-windows")
  const boot = app.isPackaged ? launch() : undefined
  if (!boot && !app.requestSingleInstanceLock()) return app.quit()
  app.on("window-all-closed", () => app.quit())
  await app.whenReady()
  if (boot?.mode === "check") await copySlot(boot.source, boot.data)
  await createWindow(boot?.data ?? app.getPath("userData"), boot)
}

void main().catch(() => app.exit(1))
