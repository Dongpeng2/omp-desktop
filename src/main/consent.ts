import { join } from "node:path"
import { BrowserWindow, screen, session } from "electron"
import layout from "../preload/consent.css?raw"
import html from "../preload/consent.html?raw"
import controls from "../renderer/controls.css?raw"
import { type ConsentPrompt, consentDelay, validToken } from "../shared/consent"

// 정적 번들만 문서에 넣는다. 확인할 값은 격리된 preload에서 텍스트로만 표시한다.
const url = `data:text/html;charset=utf-8,${encodeURIComponent(html.replace("<style></style>", `<style>${controls}\n${layout}</style>`))}`
let isolated: Electron.Session | undefined

function confirmationSession() {
  if (isolated) return isolated
  isolated = session.fromPartition("desktop-consent", { cache: false })
  isolated.setPermissionCheckHandler(() => false)
  isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  isolated.on("will-download", (event) => event.preventDefault())
  isolated.webRequest.onBeforeRequest((details, done) => {
    done({ cancel: details.resourceType !== "mainFrame" || details.url !== url })
  })
  return isolated
}

export function showConsent(owner: BrowserWindow, data: ConsentPrompt, signal: AbortSignal) {
  const draft = data.draftReview || data.draftDiscard
  if ((draft && data.login) || (data.draftReview && data.draftDiscard))
    return Promise.resolve(false)
  const preview = data.draftReview?.text !== undefined
  const origin = owner.webContents.mainFrame
  const bounds = owner.getBounds()
  const area = screen.getDisplayMatching(bounds).workArea
  const width = Math.min(preview ? 760 : 520, area.width)
  const maximum = Math.min(600, area.height)
  const panel = new BrowserWindow({
    parent: owner,
    title: "OMP Desktop",
    width,
    height: maximum,
    modal: true,
    frame: false,
    show: false,
    resizable: !!data.draftReview,
    ...(preview && { minWidth: Math.min(640, area.width), minHeight: Math.min(440, area.height) }),
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    webPreferences: {
      session: confirmationSession(),
      preload: join(__dirname, "../preload/consent.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
    },
  })
  const contents = panel.webContents
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-attach-webview", (event) => event.preventDefault())
  contents.on("will-frame-navigate", (event) => event.preventDefault())
  contents.on("will-navigate", (event) => event.preventDefault())

  return new Promise<boolean | string>((resolve) => {
    let phase: "load" | "sent" | "open" | "done" = "load"
    let armedAt = Number.POSITIVE_INFINITY
    let generation = 0
    let timer: NodeJS.Timeout | undefined
    const timeout = setTimeout(cancel, 300_000)
    function finish(accepted: boolean | string, fromBlur = false) {
      if (phase === "done") return
      phase = "done"
      signal.removeEventListener("abort", cancel)
      clearTimeout(timeout)
      clearTimeout(timer)
      function close() {
        if (!panel.isDestroyed()) panel.destroy()
        resolve(accepted)
      }
      // 취소는 즉시 확정하되 Windows가 초점을 옮기는 도중에 뷰를 파괴하지 않는다.
      if (fromBlur) setImmediate(close)
      else close()
    }
    function cancel() {
      finish(false)
    }
    function ownsDocument() {
      return (
        !signal.aborted &&
        !owner.isDestroyed() &&
        owner.isVisible() &&
        !owner.isMinimized() &&
        !owner.webContents.isDestroyed() &&
        owner.webContents.mainFrame === origin &&
        !panel.isDestroyed() &&
        panel.getParentWindow() === owner &&
        !contents.isDestroyed() &&
        contents.mainFrame.url === url
      )
    }
    function disarm() {
      clearTimeout(timer)
      generation++
      armedAt = Number.POSITIVE_INFINITY
    }
    function focused() {
      return panel.isVisible() && panel.isFocused() && contents.isFocused()
    }
    function focus() {
      if (phase !== "open" || !focused()) return
      disarm()
      armedAt = performance.now() + consentDelay
      timer = setTimeout(() => {
        if (ownsDocument() && focused()) contents.send("consent:arm", generation)
      }, consentDelay)
    }
    signal.addEventListener("abort", cancel, { once: true })
    const blur = draft ? () => finish(false, true) : disarm
    panel.on("focus", focus)
    panel.on("blur", blur)
    contents.on("focus", focus)
    contents.on("blur", blur)
    panel.on("hide", cancel)
    panel.on("closed", cancel)
    contents.on("render-process-gone", cancel)
    contents.on("preload-error", cancel)
    contents.on("did-fail-load", cancel)
    contents.on("destroyed", cancel)
    function allowed(event: Electron.IpcMainEvent, id: unknown, value: unknown) {
      return (
        ownsDocument() &&
        event.sender === contents &&
        event.senderFrame === contents.mainFrame &&
        id === data.id &&
        phase === "open" &&
        value === generation &&
        performance.now() >= armedAt &&
        focused()
      )
    }
    if (data.login)
      contents.ipc.once("consent:credential", (event, id, value, token) => {
        if (!allowed(event, id, value) || !validToken(token)) return cancel()
        finish(token)
      })
    contents.ipc.on("consent:reply", (event, id, action, value) => {
      if (
        !ownsDocument() ||
        event.sender !== contents ||
        event.senderFrame !== contents.mainFrame ||
        id !== data.id
      )
        return cancel()
      if (action === "ready" && phase === "sent" && Number.isSafeInteger(value) && value > 0) {
        const height = preview ? maximum : Math.min(value, maximum)
        const x = Math.max(
          area.x,
          Math.min(area.x + area.width - width, Math.round(bounds.x + (bounds.width - width) / 2)),
        )
        const y = Math.max(
          area.y,
          Math.min(
            area.y + area.height - height,
            Math.round(bounds.y + (bounds.height - height) / 2),
          ),
        )
        panel.setBounds({ x, y, width, height })
        phase = "open"
        panel.show()
        focus()
        return
      }
      finish(!data.login && action === "accept" && allowed(event, id, value))
    })
    void panel.loadURL(url).then(() => {
      if (!ownsDocument() || phase !== "load") return cancel()
      contents.on("did-start-navigation", cancel)
      phase = "sent"
      contents.send("consent:show", data)
    }, cancel)
  })
}
