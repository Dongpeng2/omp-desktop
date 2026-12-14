import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { app, BrowserWindow, Menu, nativeTheme, screen, session } from "electron"
import { appApi } from "../shared/ipc"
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
import { transfer } from "./transfer"

function createWindow() {
  Menu.setApplicationMenu(null)
  const userData = app.getPath("userData")
  const diagnostics = new Diagnostics(userData)
  const preferences = new Preferences(join(userData, "settings.json"))
  const ko = () => korean(preferences.current.settings)
  if (preferences.current.readOnly) diagnostics.record("io", "settings")
  let db: ReturnType<typeof openDatabase> | undefined
  try {
    db = openDatabase(userData)
  } catch {
    diagnostics.record("io", "storage")
  }
  const { bounds } = preferences.current.settings.layout
  const area = (bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()).workArea
  const width = Math.min(area.width, Math.max(640, bounds?.width ?? 1536))
  const height = Math.min(area.height, Math.max(440, bounds?.height ?? 960))
  const win = new BrowserWindow({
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
  const handle = bindWindow(win, url, (code, op) => {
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
  })
  const runtime = new Runtime(win, db, userData, ko)
  const projects = db ? new Projects(db) : undefined
  const sessions = db && projects ? new Sessions(win, db, projects, runtime, ko) : undefined
  runtime.bind(handle, sessions)
  sessions?.bind(handle)
  bindProjects(handle, win, db, projects, runtime, ko, sessions)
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
  let approved = false
  let closing = false
  win.on("close", (event) => {
    if (!approved && (runtime.idle || runtime.pids.length || sessions?.needsFlush)) {
      event.preventDefault()
      if (closing) return
      closing = true
      void (async () => {
        try {
          await runtime.idle
          await runtime.exclusive(async () => {
            if (sessions) await sessions.beforeClose()
            else await runtime.release()
          })
          if (!win.isDestroyed() && !runtime.pids.length) {
            approved = true
            win.close()
          }
        } catch (error) {
          if (!(error instanceof DesktopError && error.code === "cancelled"))
            diagnostics.record("disconnected", "chat")
        } finally {
          closing = false
        }
      })()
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
  return win.loadURL(url)
}

if (app.requestSingleInstanceLock()) {
  app.whenReady().then(createWindow)
  app.on("window-all-closed", () => app.quit())
} else {
  app.quit()
}
