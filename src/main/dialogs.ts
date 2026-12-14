import { writeFile } from "node:fs/promises"
import { app, type BrowserWindow, dialog } from "electron"
import type { Settings } from "../shared/settings"
import { DesktopError } from "./ipc"

export function korean({ locale }: Settings) {
  return locale === "auto" ? /^ko(-|$)/i.test(app.getLocale()) : locale === "ko"
}

export async function confirm(
  win: BrowserWindow,
  ko: boolean,
  message: string,
  detail: string,
  action: string,
) {
  const { response } = await dialog.showMessageBox(win, {
    type: "warning",
    buttons: [ko ? "취소" : "Cancel", action],
    defaultId: 0,
    cancelId: 0,
    message,
    detail,
    noLink: true,
  })
  if (response !== 1 || win.isDestroyed()) throw new DesktopError("cancelled")
}

export async function choose(win: BrowserWindow, kind: "directory" | "json" | "exe") {
  const { canceled, filePaths } = await dialog.showOpenDialog(
    win,
    kind === "directory"
      ? {
          properties: ["openDirectory"],
        }
      : {
          properties: ["openFile"],
          filters: [{ name: kind.toUpperCase(), extensions: [kind] }],
        },
  )
  const path = filePaths[0]
  if (win.isDestroyed() || canceled || !path) throw new DesktopError("cancelled")
  return path
}

export async function saveText(win: BrowserWindow, defaultPath: string, text: string) {
  const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath })
  if (win.isDestroyed() || canceled || !filePath) throw new DesktopError("cancelled")
  try {
    await writeFile(filePath, text, { flag: "wx", mode: 0o600, flush: true })
  } catch (error) {
    throw new DesktopError((error as NodeJS.ErrnoException).code === "EEXIST" ? "conflict" : "io")
  }
}
