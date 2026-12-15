import { expect, test } from "vitest"
import { evaluateSettingCondition } from "./settings-visibility"

const tui = { version: "19.6.1", host: "tui", sameSession: true }
const ready = { ...tui, settingsInitialized: true }

test("R11-AC6 같은 버전·세션의 CLI 터미널 관측만 사용하며 설정 초기화와 무관하다", () => {
  for (const version of ["19.6.0", "19.6.1"]) {
    const session = { ...tui, version, settingsInitialized: false }
    expect(evaluateSettingCondition("macOS", { ...session, platform: "darwin" })).toBe(true)
    expect(evaluateSettingCondition("macOS", { ...session, platform: "win32" })).toBe(false)
    expect(evaluateSettingCondition("macOS", { ...session, platform: "unknown" })).toBeUndefined()
    expect(evaluateSettingCondition("macOS", session)).toBeUndefined()
    expect(evaluateSettingCondition("hasImageProtocol", session)).toBeUndefined()
    expect(evaluateSettingCondition("nativeRendering", session)).toBeUndefined()
    for (const flag of [true, false]) {
      const terminal = { ...session, terminalImagesIsNull: flag, nativeRendering: flag }
      expect(evaluateSettingCondition("hasImageProtocol", terminal)).toBe(!flag)
      expect(evaluateSettingCondition("nativeRendering", terminal)).toBe(flag)
    }
  }
  for (const mismatch of [
    { version: "19.7.0" },
    { version: undefined },
    { host: "rpc" },
    { host: "acp" },
    { host: undefined },
    { sameSession: false },
    { sameSession: undefined },
  ]) {
    const other = { ...tui, ...mismatch, platform: "darwin" }
    expect(evaluateSettingCondition("macOS", other)).toBeUndefined()
  }
})

test.each([
  ["advisorEnabled", "advisor.enabled"],
  ["vimModeEnabled", "tui.vimMode"],
  ["composerPredictionsEnabled", "composer.predictions"],
  ["usageLinesShown", "display.usage.enabled"],
  ["autolearnActive", "autolearn.enabled"],
  ["usageAwareFallbackEnabled", "retry.usageAwareFallback"],
  ["planModeEnabled", "plan.enabled"],
] as const)("R11-AC6 %s는 %s의 출처가 확인된 적용값만 따른다", (condition, key) => {
  for (const [value, expected] of [
    [true, true],
    [false, false],
    ["true", undefined],
    [1, undefined],
    [undefined, undefined],
  ] as const) {
    const effective = { [key]: { value, provenance: "env" } }
    expect(evaluateSettingCondition(condition, { ...ready, effective })).toBe(expected)
  }
  for (const provenance of ["unknown", undefined]) {
    const effective = { [key]: { value: true, provenance } }
    expect(evaluateSettingCondition(condition, { ...ready, effective })).toBeUndefined()
  }
  const effective = { [key]: { value: true, provenance: "project" } }
  expect(evaluateSettingCondition(condition, { ...ready, effective })).toBe(true)
  expect(evaluateSettingCondition(condition, { ...tui, effective })).toBeUndefined()
  expect(evaluateSettingCondition(condition, { ...ready, effective, host: "rpc" })).toBeUndefined()
  expect(evaluateSettingCondition(condition, ready)).toBeUndefined()
  expect(evaluateSettingCondition(condition, { ...tui, settingsInitialized: false })).toBe(false)
})

test("R11-AC6 요청별 사용량은 표시가 꺼진 경우만 숨김으로 확정하고 항목 목록은 추측하지 않는다", () => {
  for (const [value, expected] of [
    [false, false],
    [true, undefined],
    ["false", undefined],
    [undefined, undefined],
  ] as const) {
    const effective = {
      "display.usage.enabled": { value, provenance: "global" },
      "display.usage.items": { value: ["request.cost"], provenance: "global" },
    }
    expect(evaluateSettingCondition("requestUsageShown", { ...ready, effective })).toBe(expected)
  }
  const effective = { "display.usage.enabled": { value: true, provenance: "default" } }
  expect(evaluateSettingCondition("requestUsageShown", { ...ready, effective })).toBeUndefined()
})

test("R11-AC6 미등록 조건이나 상속된 키는 초기화 상태나 값에 관계없이 미확인이다", () => {
  const effective = Object.create({ "advisor.enabled": { value: true, provenance: "env" } })
  expect(evaluateSettingCondition("advisorEnabled", { ...ready, effective })).toBeUndefined()
  for (const condition of ["", "unknown", "toString", "__proto__", "futureNotProject"]) {
    for (const settingsInitialized of [false, true]) {
      expect(evaluateSettingCondition(condition, { ...tui, settingsInitialized })).toBeUndefined()
    }
  }
})

test("R11-AC6 계획 모드나 자동 저장이 꺼지면 나머지 값이 없어도 저장 경로를 숨긴다", () => {
  for (const [enabled, autosave, expected] of [
    [true, true, true],
    [true, false, false],
    [true, undefined, undefined],
    [false, true, false],
    [false, false, false],
    [false, undefined, false],
    [undefined, true, undefined],
    [undefined, false, false],
    [undefined, undefined, undefined],
    ["true", true, undefined],
    [true, 1, undefined],
  ] as const) {
    const effective = {
      "plan.enabled": { value: enabled, provenance: "project" },
      "plan.autosave": { value: autosave, provenance: "global" },
    }
    expect(evaluateSettingCondition("planAutosaveEnabled", { ...ready, effective })).toBe(expected)
  }
  const effective = { "plan.enabled": { value: false, provenance: "runtime" } }
  expect(evaluateSettingCondition("planAutosaveEnabled", { ...ready, effective })).toBe(false)
})

test("R11-AC6 메모리 백엔드와 자동 사고는 해당 버전에서 유효한 적용값끼리만 비교한다", () => {
  for (const [value, hindsight, mnemopi] of [
    ["hindsight", true, false],
    ["mnemopi", false, true],
    ["off", false, false],
    ["local", false, false],
    ["sharpshooter", false, false],
    ["Hindsight", undefined, undefined],
    [true, undefined, undefined],
    [undefined, undefined, undefined],
  ] as const) {
    const effective = { "memory.backend": { value, provenance: "runtime" } }
    expect(evaluateSettingCondition("hindsightActive", { ...ready, effective })).toBe(hindsight)
    expect(evaluateSettingCondition("mnemopiActive", { ...ready, effective })).toBe(mnemopi)
  }
  for (const version of ["19.6.0", "19.6.1"]) {
    for (const [value, expected] of [
      ["auto", true],
      ["minimal", false],
      ["low", false],
      ["medium", false],
      ["high", false],
      ["xhigh", false],
      ["max", false],
      ["persistent", false],
      ["off", undefined],
      ["AUTO", undefined],
      [true, undefined],
      [undefined, undefined],
    ] as const) {
      const effective = { defaultThinkingLevel: { value, provenance: "overlay" } }
      const session = { ...ready, version, effective }
      expect(evaluateSettingCondition("autoThinkingActive", session)).toBe(expected)
    }
  }
})

test.each([
  ["contextFilesExtraNotProject", "contextFiles.extra"],
  ["restrictedFoldersNotProject", "tools.restrictedFolders"],
  ["perCallModelAllowNotProject", "task.perCallModelAllow"],
  ["unpausedProvidersNotProject", "auth.unpausedProviders"],
  ["lspProjectConfigNotProject", "lsp.projectConfig"],
  ["lspLocalBinariesNotProject", "lsp.localBinaries"],
  ["lspWorkspaceDiagnosticsNotProject", "lsp.workspaceDiagnostics"],
] as const)("R11-AC6 %s · %s의 최종 출처가 프로젝트일 때만 숨긴다", (condition, key) => {
  for (const [provenance, expected] of [
    ["env", true],
    ["runtime", true],
    ["overlay", true],
    ["project", false],
    ["global", true],
    ["default", true],
    ["Project", undefined],
    ["constructor", undefined],
    [undefined, undefined],
  ] as const) {
    const effective = { [key]: { provenance } }
    expect(evaluateSettingCondition(condition, { ...ready, effective })).toBe(expected)
  }
  expect(evaluateSettingCondition(condition, ready)).toBeUndefined()
  expect(evaluateSettingCondition(condition, { ...tui, settingsInitialized: false })).toBe(false)
})
