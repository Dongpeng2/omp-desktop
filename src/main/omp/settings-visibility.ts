type CliObservation = {
  version?: string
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
  if (session.version !== "19.6.0" && session.version !== "19.6.1") return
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
  // 사용량 표시를 켜도 요청별 항목을 선택했다는 근거는 없다.
  if (condition === "requestUsageShown") return value === false ? false : undefined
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
