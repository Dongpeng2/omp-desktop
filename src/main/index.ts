import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { app, BrowserWindow, ipcMain, Menu, nativeTheme, screen, session } from "electron"
import { appApi } from "../shared/ipc"
import { runtimeApi } from "../shared/runtime-api"
import { terminalApi } from "../shared/terminal"
import { openDatabase } from "./database"
import { Diagnostics } from "./diagnostics"
import { bindDialogs, korean } from "./dialogs"
import { bindWindow, DesktopError } from "./ipc"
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
import { idle } from "./updates/startup"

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
      color: dark ? "#191a1d" : "#fafafa",
      symbolColor: dark ? "#eeeff2" : "#202126",
    })
  }
  updateFrame()
  nativeTheme.on("updated", updateFrame)
  win.once("closed", () => nativeTheme.removeListener("updated", updateFrame))
  let pending = 0
  let reserved = false
  let restart = false
  const distribution = checking
    ? undefined
    : boot?.distribution(
        async () => {
          const available = () =>
            db &&
            !preferences.current.readOnly &&
            !win.isDestroyed() &&
            !win.webContents.isDestroyed() &&
            win.webContents.mainFrame.url === url &&
            pending === 1 &&
            !runtime.active &&
            !terminals?.active &&
            idle(db)
          if (reserved || !available()) throw new DesktopError("busy")
          reserved = true
          try {
            await runtime.exclusive(() => runtime.release())
            if (runtime.pids.length || !available()) throw new DesktopError("busy")
            const { revision, settings } = preferences.current
            if (
              preferences.update(revision, {
                layout: { ...settings.layout, bounds: win.getNormalBounds() },
              })
            )
              throw new DesktopError("io")
            return () => {
              reserved = false
            }
          } catch (error) {
            reserved = false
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
        op.startsWith("session:")
          ? "chat"
          : op.startsWith("project:")
            ? "project"
            : op.startsWith("runtime:")
              ? "runtime"
              : "settings",
      )
    },
    (channel) => {
      if (reserved || (checking && channel !== appApi.snapshot.channel))
        throw new DesktopError("busy")
      if (
        (channel === runtimeApi.install.channel && terminals?.locked) ||
        (channel === terminalApi.open.channel && runtime.active)
      )
        throw new DesktopError("busy")
      pending++
      return () => {
        pending--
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
  const sessions = db && projects ? new Sessions(win, db, projects, runtime, ko) : undefined
  runtime.bind(handle, sessions)
  sessions?.bind(handle)
  bindProjects(handle, win, db, projects, runtime, ko, terminals)
  bindReports(handle, win, diagnostics, runtime, ko)
  win.once("closed", () => db?.close())
  handle(appApi.snapshot, () => preferences.current)
  handle(appApi.settingsTransfer, async ({ action, revision }) => {
    const result = await transfer(win, preferences, action, revision)
    if (result.applied) updateFrame()
    return result
  })
  handle(appApi.preferences, ({ revision, patch }) => {
    const code = preferences.update(revision, patch)
    if (code) throw new DesktopError(code)
    if (patch.theme) updateFrame()
    return preferences.current
  })
  win.on("close", (event) => {
    if (reserved && !restart) {
      event.preventDefault()
      return
    }
    if (checking || restart) return
    if (runtime.idle) {
      event.preventDefault()
      void runtime.idle.then(() => {
        if (!win.isDestroyed()) win.close()
      })
      return
    }
    if (terminals?.active) {
      event.preventDefault()
      queueMicrotask(() => {
        void runtime
          .exclusive(() => terminals.shutdown())
          .then(() => {
            if (!win.isDestroyed()) win.close()
          })
          .catch((error) => {
            if (!(error instanceof DesktopError && error.code === "cancelled"))
              diagnostics.record("busy", "project")
          })
      })
      return
    }
    if (runtime.pids.length) {
      event.preventDefault()
      void runtime
        .exclusive(() => runtime.release())
        .catch(() => diagnostics.record("disconnected", "chat"))
        .then(() => {
          if (!win.isDestroyed() && !runtime.pids.length) win.close()
        })
      return
    }
    const { settings, revision, readOnly } = preferences.current
    if (!readOnly)
      preferences.update(revision, {
        layout: { ...settings.layout, bounds: win.getNormalBounds() },
      })
  })
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  )
  session.defaultSession.on("will-download", (event) => event.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  win.webContents.on("will-navigate", (event) => event.preventDefault())
  win.webContents.on("will-frame-navigate", (event) => event.preventDefault())
  win.webContents.on("will-attach-webview", (event) => event.preventDefault())
  app.on("second-instance", () => {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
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
