import { settingsSource } from "./settings-catalog"

type CliObservation = {
  version?: string
  sha256?: string
  host?: string
  sameSession?: boolean
  platform?: string
  terminalImagesIsNull?: boolean
  nativeRendering?: boolean
  settingsInitialized?: boolean
  // 파일·패널 값이 아니라 같은 TUI 세션에서 관측한 get 값과 그 출처다.
  effective?: Readonly<Record<string, { value?: unknown; provenance?: string }>>
}

const sources = ["env", "runtime", "overlay", "project", "global", "default"]
const backends = ["off", "local", "hindsight", "mnemopi", "sharpshooter"]
const thinking = ["auto", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"]
const keys: Record<string, string> = {
  advisorEnabled: "advisor.enabled",
  vimModeEnabled: "tui.vimMode",
  composerPredictionsEnabled: "composer.predictions",
  usageLinesShown: "display.usage.enabled",
  requestUsageShown: "display.usage.enabled",
  hindsightActive: "memory.backend",
  mnemopiActive: "memory.backend",
  autoThinkingActive: "defaultThinkingLevel",
  autolearnActive: "autolearn.enabled",
  usageAwareFallbackEnabled: "retry.usageAwareFallback",
  planModeEnabled: "plan.enabled",
  planAutosaveEnabled: "plan.autosave",
  contextFilesExtraNotProject: "contextFiles.extra",
  restrictedFoldersNotProject: "tools.restrictedFolders",
  perCallModelAllowNotProject: "task.perCallModelAllow",
  unpausedProvidersNotProject: "auth.unpausedProviders",
  lspProjectConfigNotProject: "lsp.projectConfig",
  lspLocalBinariesNotProject: "lsp.localBinaries",
  lspWorkspaceDiagnosticsNotProject: "lsp.workspaceDiagnostics",
}

// CLI 표시 조건만 판정한다. undefined는 숨김(false)과 다른 미확인 상태다.
export function evaluateSettingCondition(
  condition: string,
  session: CliObservation,
): boolean | undefined {
  if (!settingsSource(session)) return
  if (session.host !== "tui" || session.sameSession !== true) return

  const { platform, terminalImagesIsNull, nativeRendering } = session
  switch (condition) {
    case "macOS":
      if (platform === "darwin") return true
      if (platform === "win32" || platform === "linux") return false
      return
    case "hasImageProtocol":
      return typeof terminalImagesIsNull === "boolean" ? !terminalImagesIsNull : undefined
    case "nativeRendering":
      return typeof nativeRendering === "boolean" ? nativeRendering : undefined
  }

  const key = Object.hasOwn(keys, condition) ? keys[condition] : undefined
  if (!key) return
  if (session.settingsInitialized !== true) {
    return session.settingsInitialized === false ? false : undefined
  }
  const plan =
    condition === "planAutosaveEnabled"
      ? evaluateSettingCondition("planModeEnabled", session)
      : true
  if (plan === false) return false

  const { effective } = session
  if (!effective || !Object.hasOwn(effective, key)) return
  const observation = effective[key]
  if (!observation?.provenance || !sources.includes(observation.provenance)) return
  if (condition.endsWith("NotProject")) return observation.provenance !== "project"
  const { value } = observation
  if (condition === "requestUsageShown") {
    if (observation.provenance === "env" || typeof value !== "boolean") return
    if (!value) return false
    const itemsKey = "display.usage.items"
    if (!Object.hasOwn(effective, itemsKey)) return
    const items = effective[itemsKey]
    if (!items?.provenance || items.provenance === "env" || !sources.includes(items.provenance))
      return
    if (!Array.isArray(items.value)) return
    let shown = false
    for (const item of items.value) {
      if (typeof item !== "string") return
      if (item.startsWith("request.")) shown = true
    }
    return shown
  }
  if (key === "memory.backend") {
    if (typeof value !== "string" || !backends.includes(value)) return
    return value === (condition === "hindsightActive" ? "hindsight" : "mnemopi")
  }
  if (condition === "autoThinkingActive") {
    if (typeof value !== "string" || !thinking.includes(value)) return
    return value === "auto"
  }
  return typeof value === "boolean" ? value && plan : undefined
}
