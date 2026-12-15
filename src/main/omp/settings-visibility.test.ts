import { expect, test } from "vitest"
import { evaluateSettingCondition } from "./settings-visibility"

const v0 = {
  version: "19.6.0",
  sha256: "691bdc9e554988fdaa74b6337c2f3d7873742452505c7c18a799e71667b3f4a3",
}
const v1 = {
  version: "19.6.1",
  sha256: "1404178962e67a778da5cbb4d83a4cae92e1e5cd56214caac8cd853fc1435107",
}
const tui = { ...v1, host: "tui", sameSession: true }
const ready = { ...tui, settingsInitialized: true }

test("R11-AC6 같은 버전·세션의 CLI 터미널 관측만 사용하며 설정 초기화와 무관하다", () => {
  for (const build of [v0, v1]) {
    const session = { ...tui, ...build, settingsInitialized: false }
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

test("R11-AC6 요청별 사용량은 검증된 같은 TUI의 적용 목록에서만 판정한다", () => {
  const enabledKey = "display.usage.enabled"
  const itemsKey = "display.usage.items"
  const enabled = { value: true, provenance: "global" }
  const items = { value: ["turn.cost", "request.cost"], provenance: "project" }
  const effective = { [enabledKey]: enabled, [itemsKey]: items }
  const session = { ...ready, effective }
  const condition = "requestUsageShown"
  for (const build of [v0, v1]) {
    for (const [value, expected] of [
      [[], false],
      [["turn.cost"], false],
      [["turn.time", "turn.tokens", "turn.cost"], false],
      [["request.time"], true],
      [["turn.tokens", "request.foo"], true],
      [["request."], true],
      [["Request.cost", "request", "turn.request.foo"], false],
      [[1], undefined],
      [["request.foo", false], undefined],
      ["request.time", undefined],
      [undefined, undefined],
    ] as const) {
      expect(
        evaluateSettingCondition(condition, {
          ...session,
          ...build,
          effective: { ...effective, [itemsKey]: { ...items, value } },
        }),
      ).toBe(expected)
    }
    for (const provenance of ["runtime", "overlay", "project", "global", "default"]) {
      expect(
        evaluateSettingCondition(condition, {
          ...session,
          ...build,
          effective: {
            [enabledKey]: { ...enabled, provenance },
            [itemsKey]: { ...items, provenance },
          },
        }),
      ).toBe(true)
    }
  }
  for (const value of ["true", "false", 1, undefined]) {
    expect(
      evaluateSettingCondition(condition, {
        ...session,
        effective: { ...effective, [enabledKey]: { ...enabled, value } },
      }),
    ).toBeUndefined()
  }
  const off = { [enabledKey]: { ...enabled, value: false } }
  expect(evaluateSettingCondition(condition, { ...session, effective: off })).toBe(false)
  expect(
    evaluateSettingCondition(condition, { ...session, effective: { ...effective, ...off } }),
  ).toBe(false)
  expect(evaluateSettingCondition(condition, { ...session, settingsInitialized: false })).toBe(
    false,
  )
  for (const provenance of ["env", "unknown", undefined]) {
    for (const key of [enabledKey, itemsKey] as const) {
      const bad = { ...effective, [key]: { ...effective[key], provenance } }
      expect(evaluateSettingCondition(condition, { ...session, effective: bad })).toBeUndefined()
    }
  }
  for (const missing of [
    { [enabledKey]: { value: true, provenance: "default" } },
    { [itemsKey]: items },
    Object.assign(Object.create({ [itemsKey]: items }), { [enabledKey]: enabled }),
    Object.assign(Object.create({ [enabledKey]: enabled }), { [itemsKey]: items }),
  ])
    expect(evaluateSettingCondition(condition, { ...session, effective: missing })).toBeUndefined()
  for (const other of [
    { version: "19.7.0" },
    { version: v0.version, sha256: v1.sha256 },
    { version: v1.version, sha256: v0.sha256 },
    { sha256: undefined },
    { host: "rpc" },
    { host: "acp" },
    { sameSession: false },
    { settingsInitialized: undefined },
  ])
    expect(evaluateSettingCondition(condition, { ...session, ...other })).toBeUndefined()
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
  for (const build of [v0, v1]) {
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
      const session = { ...ready, ...build, effective }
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
