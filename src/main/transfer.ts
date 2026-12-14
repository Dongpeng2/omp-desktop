import type { BrowserWindow } from "electron"
import { settingsSchema } from "../shared/settings"
import { choose, confirm, korean, saveText } from "./dialogs"
import { DesktopError } from "./ipc"
import { type Preferences, readJson } from "./preferences"
import { settingChanges } from "./setting-changes"

export async function transfer(
  win: BrowserWindow,
  preferences: Preferences,
  action: "import" | "export",
  revision: number,
) {
  const current = preferences.current
  if (current.readOnly) throw new DesktopError("io")
  if (current.revision !== revision) throw new DesktopError("stale")
  if (action === "export") {
    await saveText(
      win,
      "omp-desktop-settings.json",
      JSON.stringify(settingsSchema.parse(current.settings), null, 2),
    )
    return { ...current, applied: false, changes: [] }
  }

  const path = await choose(win, "json")
  let text: string | undefined
  let settings: unknown
  try {
    text = readJson(path)
    settings = JSON.parse(text ?? "")
  } catch {
    throw new DesktopError("invalid")
  }
  const next = settingsSchema.safeParse(settings)
  if (!next.success) throw new DesktopError("invalid")
  const changes = settingsSchema
    .keyof()
    .options.filter(
      (key) => JSON.stringify(current.settings[key]) !== JSON.stringify(next.data[key]),
    )
  if (!changes.length) return { ...current, changes, applied: false }
  const ko = korean(current.settings)
  await confirm(win, ko, {
    title: ko
      ? "Desktop 설정을 모든 프로젝트에 적용할까요?"
      : "Apply Desktop settings to all projects?",
    fields: settingChanges(current.settings, next.data, ko),
    action: ko ? "가져오기" : "Import",
  })
  if (readJson(path) !== text) throw new DesktopError("conflict")
  const { schemaVersion: _, ...patch } = next.data
  const code = preferences.update(revision, patch)
  if (code) throw new DesktopError(code)
  return { ...preferences.current, changes, applied: true }
}
