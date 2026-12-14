import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { app, type BrowserWindow, dialog } from "electron"
import { type Consent, consentDelay } from "../shared/consent"
import type { Settings } from "../shared/settings"
import { showConsent } from "./consent"
import { DesktopError } from "./ipc"

export function korean({ locale }: Settings) {
  return locale === "auto" ? /^ko(-|$)/i.test(app.getLocale()) : locale === "ko"
}

type Owner = {
  theme: () => Settings["theme"]
  pending?: AbortController
  next: number
  closing: boolean
}
const owners = new WeakMap<BrowserWindow, Owner>()

export function bindDialogs(win: BrowserWindow, theme: Owner["theme"]) {
  const owner: Owner = { theme, next: 0, closing: false }
  owners.set(win, owner)
  const cancel = () => owner.pending?.abort()
  win.on("close", (event) => {
    owner.closing = true
    cancel()
    queueMicrotask(() => {
      if (event.defaultPrevented) owner.closing = false
    })
  })
  win.on("closed", cancel)
  win.on("hide", cancel)
  win.on("minimize", cancel)
  win.webContents.on("did-start-navigation", cancel)
  win.webContents.on("render-process-gone", cancel)
  win.webContents.on("destroyed", cancel)
}

async function owned<T>(
  win: BrowserWindow,
  run: (owner: Owner, signal: AbortSignal) => Promise<T>,
) {
  const owner = owners.get(win)
  if (!owner || owner.closing || win.isDestroyed() || !win.isVisible() || win.isMinimized())
    throw new DesktopError("cancelled")
  if (owner.pending) throw new DesktopError("busy")
  const controller = new AbortController()
  owner.pending = controller
  try {
    const result = await run(owner, controller.signal)
    if (controller.signal.aborted) throw new DesktopError("cancelled")
    return result
  } finally {
    owner.pending = undefined
  }
}

function decision(
  win: BrowserWindow,
  ko: boolean,
  content: Consent,
  login: boolean,
  aborted?: AbortSignal,
) {
  return owned(win, async (owner, signal) => {
    if (aborted) signal = AbortSignal.any([signal, aborted])
    const wait = owner.next - performance.now()
    if (wait > 0) {
      try {
        await delay(wait, undefined, { signal })
      } catch (error) {
        if (!signal.aborted) throw error
      }
    }
    if (signal.aborted) throw new DesktopError("cancelled")
    const accepted = await showConsent(
      win,
      { ...content, id: randomUUID(), ko, theme: owner.theme(), login },
      signal,
    )
    if (!accepted) {
      owner.next = performance.now() + consentDelay
      throw new DesktopError("cancelled")
    }
    return accepted
  })
}

export async function confirm(
  win: BrowserWindow,
  ko: boolean,
  content: Consent,
  signal?: AbortSignal,
) {
  if ((await decision(win, ko, content, false, signal)) !== true)
    throw new DesktopError("cancelled")
}

export async function loginToken(
  win: BrowserWindow,
  ko: boolean,
  content: Consent,
  signal: AbortSignal,
) {
  const secret = await decision(win, ko, content, true, signal)
  if (typeof secret !== "string") throw new DesktopError("cancelled")
  return secret
}

export async function choose(win: BrowserWindow, kind: "directory" | "json" | "exe") {
  const { canceled, filePaths } = await owned(win, () =>
    dialog.showOpenDialog(
      win,
      kind === "directory"
        ? { properties: ["openDirectory"] }
        : { properties: ["openFile"], filters: [{ name: kind.toUpperCase(), extensions: [kind] }] },
    ),
  )
  const path = filePaths[0]
  if (canceled || !path) throw new DesktopError("cancelled")
  return path
}

export async function saveText(win: BrowserWindow, defaultPath: string, text: string) {
  const { canceled, filePath } = await owned(win, () => dialog.showSaveDialog(win, { defaultPath }))
  if (canceled || !filePath) throw new DesktopError("cancelled")
  try {
    await writeFile(filePath, text, { flag: "wx", mode: 0o600, flush: true })
  } catch (error) {
    throw new DesktopError((error as NodeJS.ErrnoException).code === "EEXIST" ? "conflict" : "io")
  }
}
