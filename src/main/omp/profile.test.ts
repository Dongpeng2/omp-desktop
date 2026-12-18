import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { DesktopError } from "../ipc"
import { readRecordedRoles } from "./model-roles"
import { profileHome, readProfile } from "./profile"
import { previewGlobalSetting, readRecordedSettings, readSettingRecord } from "./settings-boolean"

function isolated() {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-profile-"))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, "작업")
  mkdirSync(cwd)
  const env = { HOME: home, USERPROFILE: home }
  return { home, cwd, env, agent: join(home, ".omp", "agent") }
}

test("R11-AC7 기호 프리셋 비교는 두 원본을 구분하고 변경된 프로젝트 지문을 거절한다", () => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  mkdirSync(join(cwd, ".omp"))
  const config = join(agent, "config.yml")
  const other = join(cwd, ".omp", "config.yml")
  const original = "symbolPreset: 'ascii'\ncolorBlindMode: false\n"
  writeFileSync(config, original)
  writeFileSync(other, "symbolPreset: nerd\n")
  const proof = readProfile(cwd, env).fingerprint
  const id = "symbolPreset"
  expect(previewGlobalSetting(cwd, proof, { id, value: "unicode" }, env)).toEqual({
    id,
    before: "ascii",
    after: "unicode",
    changed: true,
    project: "nerd",
  })
  expect(previewGlobalSetting(cwd, proof, { id, value: "ascii" }, env).changed).toBe(false)
  expect(previewGlobalSetting(cwd, proof, { id, value: null }, env).after).toBe("unset")
  writeFileSync(other, "symbolPreset: nerd\n# 변경\n")
  expect(() => previewGlobalSetting(cwd, proof, { id, value: "nerd" }, env)).toThrow("conflict")
  expect(readFileSync(config, "utf8")).toBe(original)
})

test("R11-AC7 전역 미리보기에서 프로젝트 값을 복사하지 않고 이웃 변경도 거절한다", () => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  mkdirSync(join(cwd, ".omp"))
  const config = join(agent, "config.yml")
  const id = "colorBlindMode"
  const bytes = Buffer.from("\uFEFF# 유지\r\ncolorBlindMode: false\r\nsymbolPreset: ascii\r\n")
  writeFileSync(join(cwd, ".omp", "config.yml"), "colorBlindMode: true\n")
  const inspect = () => readProfile(cwd, env).fingerprint
  const preview = (proof: string, value: boolean | null) =>
    previewGlobalSetting(cwd, proof, { id, value }, env)
  expect(() => preview(inspect(), true)).toThrow("unsupported")
  writeFileSync(config, bytes)
  const proof = inspect()
  expect(preview(proof, true)).toStrictEqual({
    id,
    before: false,
    after: true,
    changed: true,
    project: true,
  })
  expect(preview(proof, false)).toMatchObject({ after: false, changed: false })
  expect(preview(proof, null)).toMatchObject({ after: "unset", changed: true })
  expect(readFileSync(config)).toEqual(bytes)
  expect(readdirSync(agent)).toEqual(["config.yml"])
  writeFileSync(config, Buffer.concat([bytes, Buffer.from("# 새 주석\r\n")]))
  expect(() => preview(proof, true)).toThrow("conflict")
  for (const text of ["", "colorBlindMode: False\n", "colorBlindMode: true\n"]) {
    writeFileSync(config, text)
    expect(() => preview(inspect(), null)).toThrow("unsupported")
    expect(readFileSync(config, "utf8")).toBe(text)
  }
})

const catalog = [
  { provider: "local", id: "alpha", name: "비공개 표시명", reasoning: true },
  { provider: "other", id: "alpha", name: "비공개 표시명", reasoning: false },
]

test("R11-AC7 숫자 기록은 선택지 순번과 메뉴 밖 상태만 돌려주고 원문을 보존한다", () => {
  const { agent, cwd, env } = isolated()
  const project = join(cwd, ".omp")
  mkdirSync(agent, { recursive: true })
  mkdirSync(project)
  const global = "tui:\n  maxFps: 15 # 속도\n"
  const local = "tui:\n  maxFps: 60\n"
  writeFileSync(join(agent, "config.yml"), global)
  writeFileSync(join(project, "config.yml"), local)
  const { fingerprint } = readProfile(cwd, env)
  for (const version of ["19.6.0", "19.6.1"] as const) {
    expect(readSettingRecord(cwd, fingerprint, version, "tui.maxFps", env)).toStrictEqual({
      id: "tui.maxFps",
      global: 1,
      project: "outside",
    })
  }
  expect(readFileSync(join(agent, "config.yml"), "utf8")).toBe(global)
  expect(readFileSync(join(project, "config.yml"), "utf8")).toBe(local)
})

test.each([
  ["tui.spinnerInterval", "0 80 250 1000"],
  ["tui.maxFps", "30 15 4 1"],
  ["temperature", "-1 0 0.2 0.5 0.7 1"],
  ["topP", "-1 0.1 0.3 0.5 0.9 1"],
  ["topK", "-1 1 20 40 100"],
  ["minP", "-1 0.01 0.05 0.1"],
  ["presencePenalty", "-1 0 0.5 1 2"],
  ["repetitionPenalty", "-1 0.8 1 1.1 1.2 1.5"],
  ["loop.conditionTimeoutMs", "0 10000 30000 120000"],
  ["autocompleteMaxVisible", "3 5 7 10 15 20"],
  ["composer.predictionTimeoutMs", "5000 15000 30000 60000"],
  ["paste.largeMenuThreshold", "0 100 250 500 1000"],
  ["ask.timeout", "0 15 30 60 120"],
  ["recap.idleSeconds", "60 120 240 300 600"],
  ["ttsr.repeatGap", "5 10 15 20 30"],
  ["read.defaultLimit", "200 300 500 1000 5000"],
  ["lsp.requestTimeout", "10 20 30 60 120 300"],
  ["tasks.todoClearDelay", "0 60 300 900 1800 3600 -1"],
  ["browser.idleCloseSec", "0 900 1800 3600"],
  ["disassembler.maxOpen", "2 4 8 16"],
  ["disassembler.idleCloseSec", "0 300 900 1800 3600"],
  ["title.refreshAfterPrompts", "0 1 3 5 10"],
] as const)("R11-AC7 두 설치본의 %s 숫자 선택지 순번을 파일 표기와 대조한다", (id, options) => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  const file = join(agent, "config.yml")
  const key = id.replace(".", ":\n  ")
  const values = options.split(" ")
  for (const [index, value] of [...values, "73.125"].entries()) {
    writeFileSync(file, `${key}: ${value}\n`)
    const { fingerprint } = readProfile(cwd, env)
    for (const version of ["19.6.0", "19.6.1"] as const) {
      expect(readSettingRecord(cwd, fingerprint, version, id, env)).toStrictEqual({
        id,
        global: index < values.length ? index : "outside",
        project: "absent",
      })
    }
  }
})

test("R11-AC7 숫자로 변환할 수 있어도 모호한 표기와 정밀도를 잃은 기록은 구별하지 않는다", () => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  const file = join(agent, "config.yml")
  for (const raw of [
    "'0'",
    '"0"',
    "1.0",
    "0.10",
    "-0",
    "+1",
    "01",
    ".5",
    "1e3",
    "1e-7",
    "0o10",
    "0x10",
    "1_000",
    ".inf",
    ".nan",
    "9007199254740992",
    "0.20000000000000001",
    "true",
    "null",
    "[0]",
  ]) {
    writeFileSync(file, `temperature: ${raw}\n`)
    const { fingerprint } = readProfile(cwd, env)
    expect(readSettingRecord(cwd, fingerprint, "19.6.1", "temperature", env).global, raw).toBe(
      "unknown",
    )
  }
})

test("R11-AC7 한 항목의 독립된 두 파일 기록에서 인용과 모호한 평문을 구별한다", () => {
  const { agent, cwd, env } = isolated()
  const project = join(cwd, ".omp")
  mkdirSync(agent, { recursive: true })
  mkdirSync(project)
  const global = "tui:\n  autoGraph: 'off'\n  vimMode: true\napiKey: private-neighbor\n"
  const local = "tui:\n  autoGraph: off\n  vimMode: false\n"
  writeFileSync(join(agent, "config.yml"), global)
  writeFileSync(join(project, "config.yml"), local)
  const { fingerprint } = readProfile(cwd, env)
  expect(readSettingRecord(cwd, fingerprint, "19.6.0", "tui.autoGraph", env)).toStrictEqual({
    id: "tui.autoGraph",
    global: 3,
    project: "unknown",
  })
  expect(readSettingRecord(cwd, fingerprint, "19.6.0", "tui.vimMode", env)).toStrictEqual({
    id: "tui.vimMode",
    global: true,
    project: false,
  })
  expect(readFileSync(join(agent, "config.yml"), "utf8")).toBe(global)
  expect(readFileSync(join(project, "config.yml"), "utf8")).toBe(local)
})
test.each([
  ["off", "unknown"],
  ["Off", "unknown"],
  ["no", "unknown"],
  ["'off'", 3],
  ['"always"', 2],
  ["[off]", "unknown"],
  ["|-\n    smart", "unknown"],
  ['"o\\x66f"', "unknown"],
  ["null", "unknown"],
] as const)("R11-AC7 한 항목의 고정 선택지와 모호한 표기를 구분한다 (%#)", (text, expected) => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  const file = join(agent, "config.yml")
  writeFileSync(file, `tui:\n  autoGraph: ${text}\n`)
  const { fingerprint } = readProfile(cwd, env)
  const read = () => readSettingRecord(cwd, fingerprint, "19.6.1", "tui.autoGraph", env)
  expect(read()).toStrictEqual({ id: "tui.autoGraph", global: expected, project: "absent" })
  writeFileSync(file, "tui.autoGraph: auto\n")
  expect(read).toThrow("conflict")
  expect(
    readSettingRecord(cwd, readProfile(cwd, env).fingerprint, "19.6.1", "tui.autoGraph", env)
      .global,
  ).toBe("unknown")
})
test.each(["global", "project"])("R11-AC7 %s 파일 부재·미지정·네 항목 기록을 구별한다", (scope) => {
  const { agent, cwd, env, home } = isolated()
  const dir = scope === "global" ? agent : join(cwd, ".omp")
  const read = () => readRecordedSettings(cwd, readProfile(cwd, env).fingerprint, env)
  const absent = {
    colorBlindMode: "absent",
    "tui.scrollbar": "absent",
    "model.loopGuard.checkAssistantContent": "absent",
    symbolPreset: "absent",
  }
  expect(read()).toStrictEqual({ global: absent, project: absent })
  expect(existsSync(dir)).toBe(false)
  const { fingerprint } = readProfile(cwd, env)
  expect(readRecordedRoles(cwd, fingerprint, catalog, env).global.default).toBe("unset")

  mkdirSync(dir, { recursive: true })
  const file = join(dir, "config.yml")
  writeFileSync(file, "# 빈 설정\n")
  const unset = {
    colorBlindMode: "unset",
    "tui.scrollbar": "unset",
    "model.loopGuard.checkAssistantContent": "unset",
    symbolPreset: "unset",
  }
  expect(read()).toStrictEqual({ global: absent, project: absent, [scope]: unset })

  Object.defineProperty(env, "OPENAI_API_KEY", {
    get() {
      throw new Error("credential read")
    },
  })
  const bytes = Buffer.from(
    "\uFEFF# 앞 𐐀\r\ncolorBlindMode: true\r\ntui:\r\n  scrollbar: false # 기록\r\n" +
      "model:\r\n  loopGuard:\r\n    checkAssistantContent: true\r\nsymbolPreset: 'nerd'\r\n" +
      "apiKey: synthetic-neighbor\r\ndoubleEscapeAction: clear\r\nmodelRoles: {default: local/alpha}",
  )
  writeFileSync(file, bytes)
  const before = readdirSync(home, { recursive: true }).sort()
  const result = read()
  expect(result).toStrictEqual({
    global: absent,
    project: absent,
    [scope]: {
      colorBlindMode: true,
      "tui.scrollbar": false,
      "model.loopGuard.checkAssistantContent": true,
      symbolPreset: "nerd",
    },
  })
  expect(JSON.stringify(result)).not.toContain(JSON.stringify(home).slice(1, -1))
  expect(JSON.stringify(result)).not.toContain("synthetic-neighbor")
  expect(readFileSync(file)).toStrictEqual(bytes)
  expect(readdirSync(home, { recursive: true }).sort()).toStrictEqual(before)
})

test.each([
  ["True", "nerd", "nerd"],
  ["yes", "'nerd'", "nerd"],
  ['"true"', '"unicode"', "unicode"],
  ["1", "ascii", "ascii"],
  ["FALSE", "Nerd", "unknown"],
  ["'false'", "[nerd]", "unknown"],
  ["null", '"ne\\x72d"', "unknown"],
  ["", "|-\n  nerd", "unknown"],
])("R11-AC7 불리언과 기호 프리셋의 원문 표기를 구별한다 (%#)", (flag, preset, expected) => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  writeFileSync(join(agent, "config.yml"), `colorBlindMode: ${flag}\nsymbolPreset: ${preset}`)
  const { fingerprint } = readProfile(cwd, env)
  expect(readRecordedSettings(cwd, fingerprint, env).global).toStrictEqual({
    colorBlindMode: "unknown",
    "tui.scrollbar": "unset",
    "model.loopGuard.checkAssistantContent": "unset",
    symbolPreset: expected,
  })
})

test.each([
  ["tui.scrollbar: false", "tui.scrollbar"],
  ['"tui.scrollbar": false\ntui:\n  scrollbar: true', "tui.scrollbar"],
  ["tui: fullscreen", "tui.scrollbar"],
  ["tui: {scrollbar: true}", "tui.scrollbar"],
  ["model.loopGuard: false", "model.loopGuard.checkAssistantContent"],
  ["model:\n  loopGuard.checkAssistantContent: true", "model.loopGuard.checkAssistantContent"],
  [
    "model:\n  loopGuard:\n    checkAssistantContent.old: true",
    "model.loopGuard.checkAssistantContent",
  ],
  ["symbolPreset.old: ascii\nsymbolPreset: nerd", "symbolPreset"],
] as const)("R11-AC7 모호한 경로만 확인 필요로 남긴다 (%#)", (source, key) => {
  const { agent, cwd, env } = isolated()
  const project = join(cwd, ".omp")
  mkdirSync(agent, { recursive: true })
  mkdirSync(project)
  writeFileSync(join(agent, "config.yml"), "{colorBlindMode: true, symbolPreset: ascii}")
  writeFileSync(join(project, "config.yml"), `colorBlindMode: false\n${source}`)
  const { fingerprint } = readProfile(cwd, env)
  expect(readRecordedSettings(cwd, fingerprint, env)).toStrictEqual({
    global: {
      colorBlindMode: "unknown",
      "tui.scrollbar": "unknown",
      "model.loopGuard.checkAssistantContent": "unknown",
      symbolPreset: "unknown",
    },
    project: {
      colorBlindMode: false,
      "tui.scrollbar": "unset",
      "model.loopGuard.checkAssistantContent": "unset",
      symbolPreset: "unset",
      [key]: "unknown",
    },
  })
})

test("R11-AC7 설정이나 모델 원본이 달라지면 두 기록을 모두 거절한다", () => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  const config = join(agent, "config.yml")
  const models = join(agent, "models.yml")
  writeFileSync(config, "symbolPreset: ascii")
  writeFileSync(models, "providers: {local: {apiKey: synthetic-neighbor}}")
  const first = readProfile(cwd, env)
  const records = readRecordedSettings(cwd, first.fingerprint, env)
  expect(records.global.symbolPreset).toBe("ascii")
  expect(JSON.stringify(records)).not.toContain("synthetic-neighbor")
  writeFileSync(config, "symbolPreset: nerd")
  expect(() => readRecordedSettings(cwd, first.fingerprint, env)).toThrow(/^conflict$/)
  const second = readProfile(cwd, env)
  writeFileSync(models, "providers: {}")
  expect(() => readRecordedSettings(cwd, second.fingerprint, env)).toThrow(/^conflict$/)
})

test("R11-AC7 재판독에서 링크·환경 덮어쓰기·다른 설정 형식과 프로필을 거절한다", () => {
  const { agent, home, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  const file = join(agent, "config.yml")
  writeFileSync(file, "colorBlindMode: false")
  const { fingerprint } = readProfile(cwd, env)
  const read = () => readRecordedSettings(cwd, fingerprint, env)
  const alias = join(home, "alias")
  linkSync(file, alias)
  expect(read).toThrow(/^denied$/)
  rmSync(alias)
  const project = join(cwd, ".omp")
  symlinkSync(agent, project, "junction")
  expect(read).toThrow(/^denied$/)
  rmSync(project)
  for (const other of [
    join(cwd, ".env"),
    join(agent, "config.yaml"),
    join(agent, "settings.json"),
  ]) {
    writeFileSync(other, "{}")
    expect(read).toThrow(/^unsupported$/)
    rmSync(other)
  }
  const redirected = { ...env, PI_CODING_AGENT_DIR: join(home, "other") }
  const profile = readProfile(cwd, redirected)
  expect(() => readRecordedSettings(cwd, profile.fingerprint, redirected)).toThrow(/^unsupported$/)
})

test("R11-AC5 기록된 두 층에서 확인한 후보만 표시하고 원본과 지문을 보존한다", () => {
  const { agent, cwd, env } = isolated()
  const project = join(cwd, ".omp")
  mkdirSync(agent, { recursive: true })
  mkdirSync(project)
  const globalFile = join(agent, "config.yml")
  const projectFile = join(project, "config.yml")
  writeFileSync(
    globalFile,
    "\uFEFFmodelRoles:\r\n  default: local/alpha:low\r\n  custom: private/key\r\n",
  )
  writeFileSync(
    projectFile,
    "modelRoles: {default: other/alpha, smol: private/absent, plan: [private]}",
  )
  Object.defineProperty(env, "OPENAI_API_KEY", {
    get() {
      throw new Error("credential read")
    },
  })
  const before = [readFileSync(globalFile), readFileSync(projectFile)]
  const profile = readProfile(cwd, env)
  expect(readRecordedRoles(cwd, profile.fingerprint, catalog, env)).toStrictEqual({
    global: {
      default: { provider: "local", id: "alpha", thinking: "low" },
      smol: "unset",
      slow: "unset",
      plan: "unset",
      advisor: "unset",
    },
    project: {
      default: { provider: "other", id: "alpha" },
      smol: "unavailable",
      slow: "unset",
      plan: "unknown",
      advisor: "unset",
    },
  })
  expect([readFileSync(globalFile), readFileSync(projectFile)]).toStrictEqual(before)
  expect(readProfile(cwd, env)).toStrictEqual(profile)
})

test("R11-AC5 후보 목록이 비면 미지정까지 두 층 모두 확인 필요로 표시한다", () => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  writeFileSync(join(agent, "config.yml"), "modelRoles: {smol: local/alpha}")
  const { fingerprint } = readProfile(cwd, env)
  const unknown = {
    default: "unknown",
    smol: "unknown",
    slow: "unknown",
    plan: "unknown",
    advisor: "unknown",
  }
  expect(readRecordedRoles(cwd, fingerprint, [], env)).toStrictEqual({
    global: unknown,
    project: unknown,
  })
  expect(existsSync(join(cwd, ".omp"))).toBe(false)
})

test("R11-AC5 역할을 가리는 환경과 별도 프로필은 값을 읽지 않고 거부한다", () => {
  const { cwd, env } = isolated()
  const { fingerprint } = readProfile(cwd, env)
  for (const key of [
    "PI_SMOL_MODEL",
    "pi_slow_model",
    "PI_PLAN_MODEL",
    "PI_ADVISOR_MODEL",
    "PI_DEFAULT_MODEL",
    "OMP_MODEL",
    "PI_CONFIG_FILES",
    "OMP_PROFILE",
    "OMP_AUTH_BROKER_TOKEN",
  ]) {
    const masked = Object.defineProperty({ ...env }, key, {
      get() {
        throw new Error("override read")
      },
    })
    expect(() => readRecordedRoles(cwd, fingerprint, catalog, masked), key).toThrow(
      new DesktopError("unsupported"),
    )
  }
})

test("R11-AC5 기본 경로만 허용하고 지문이 일치해도 재지정한 설정은 열지 않는다", () => {
  const { home, agent, cwd, env } = isolated()
  const defaults = {
    ...env,
    PI_CONFIG_DIR: ".omp",
    PI_CODING_AGENT_DIR: agent,
    XDG_CONFIG_HOME: join(home, ".config"),
  }
  const { fingerprint } = readProfile(cwd, env)
  expect(readRecordedRoles(cwd, fingerprint, catalog, defaults).global.default).toBe("unset")
  for (const override of [
    { PI_CONFIG_DIR: ".other" },
    { PI_CODING_AGENT_DIR: join(home, "other") },
    { XDG_CONFIG_HOME: join(home, "xdg") },
  ]) {
    const redirected = { ...env, ...override }
    const profile = readProfile(cwd, redirected)
    expect(() => readRecordedRoles(cwd, profile.fingerprint, catalog, redirected)).toThrow(
      new DesktopError("unsupported"),
    )
  }
})

test.each([
  ["global", "config.yaml"],
  ["global", "settings.json"],
  ["project", "config.yaml"],
  ["project", "settings.json"],
])("R11-AC5 %s에 %s가 있으면 config.yml에 가려져도 거부한다", (scope, name) => {
  const { agent, cwd, env } = isolated()
  const dir = scope === "global" ? agent : join(cwd, ".omp")
  mkdirSync(dir, { recursive: true })
  const primary = join(dir, "config.yml")
  const alternate = join(dir, name)
  writeFileSync(primary, "modelRoles: {default: local/alpha}")
  const { fingerprint } = readProfile(cwd, env)
  const marker = Buffer.from('{"modelRoles":{"default":"private/alternate"}}')
  writeFileSync(alternate, marker)
  expect(() => readRecordedRoles(cwd, fingerprint, catalog, env)).toThrow(
    new DesktopError("unsupported"),
  )
  expect(readFileSync(alternate)).toStrictEqual(marker)
})

test("R11-AC5 점 표기 역할이 함께 있으면 겹치는 원문의 일부만 채택하지 않는다", () => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  writeFileSync(
    join(agent, "config.yml"),
    "modelRoles: {default: local/alpha}\nmodelRoles.default: private/alternate",
  )
  const { fingerprint } = readProfile(cwd, env)
  expect(() => readRecordedRoles(cwd, fingerprint, catalog, env)).toThrow(
    new DesktopError("unsupported"),
  )
})

test("R11-AC5 프로젝트 설정이 없어도 작업 위치가 사라지면 기록을 표시하지 않는다", () => {
  const { cwd, env, home } = isolated()
  const { fingerprint } = readProfile(cwd, env)
  renameSync(cwd, join(home, "이동"))
  expect(() => readRecordedRoles(cwd, fingerprint, catalog, env)).toThrow(
    new DesktopError("conflict"),
  )
})

test("R02-AC1 · R11-AC1 기본 모델이 없는 사용자 홈은 관리 조회에 허용하고 생성하지 않는다", () => {
  const { cwd, env, agent } = isolated()
  const profile = readProfile(cwd, env)
  expect(profile.agent).toBe(agent)
  expect(profile.defaultModel).toBeUndefined()
  expect(profile.needsCatalog).toBe(true)
  expect(existsSync(agent)).toBe(false)
})

test("R04-AC4 기존·미생성 설정과 탐색 경로를 감시하고 경로 변경은 새 프로필로 구별한다", () => {
  const { home, env, agent, cwd } = isolated()
  const root = join(home, ".omp")
  const project = join(cwd, ".omp")
  const xdg = join(home, "xdg")
  mkdirSync(agent, { recursive: true })
  writeFileSync(join(agent, "models.yml"), "providers: {}")
  writeFileSync(join(agent, "config.yaml"), "modelRoles: {default: static/alpha}")
  const profile = readProfile(cwd, { ...env, XDG_CONFIG_HOME: xdg })
  expect(profile.watched).toEqual(
    expect.arrayContaining([
      root,
      agent,
      project,
      xdg,
      join(xdg, "omp"),
      ...[home, root, agent, cwd].map((dir) => join(dir, ".env")),
      ...[
        "config.yml",
        "config.yaml",
        "settings.json",
        "models.yml",
        "models.yaml",
        "models.json",
      ].map((file) => join(agent, file)),
      join(project, "settings.json"),
      join(project, "config.yml"),
    ]),
  )
  expect(profile.watched).not.toContain(join(agent, "auth.db"))
  expect(profile.fingerprint).not.toBe(readProfile(cwd, env).fingerprint)
})

test("R04-AC4 같은 내용의 설정 파일로 교체해도 전송에 사용한 원본과 구별한다", () => {
  const { cwd, env, agent } = isolated()
  mkdirSync(agent, { recursive: true })
  const file = join(agent, "config.yml")
  const text = "modelRoles: {default: local/alpha}"
  writeFileSync(file, text)
  const before = readProfile(cwd, env)
  renameSync(file, join(agent, "previous.yml"))
  writeFileSync(file, text)
  expect(readProfile(cwd, env).fingerprint).not.toBe(before.fingerprint)
  expect(() => readRecordedRoles(cwd, before.fingerprint, [], env)).toThrow(
    new DesktopError("conflict"),
  )
  expect(readFileSync(file)).toStrictEqual(Buffer.from(text))
})

test("R04-AC4 설정을 덮는 환경은 값 조회 없이 전송만 막고 관리용 조회는 유지한다", () => {
  const { env, cwd } = isolated()
  const base = Object.defineProperty(env, "OPENAI_API_KEY", {
    get() {
      throw new Error("credential read")
    },
  })
  const profile = readProfile(cwd, base)
  expect(profile.chatSafe).toBe(true)
  for (const key of [
    "PI_SPOTLIGHT_EXPERIMENT",
    "PI_SMOL_MODEL",
    "pi_slow_model",
    "PI_PLAN_MODEL",
    "STENCIL_SPOTLIGHT_URL",
    "OPENAI_BASE_URL",
    "OMP_MODEL",
  ]) {
    Object.defineProperty(base, key, {
      configurable: true,
      get() {
        throw new Error("override read")
      },
    })
    const restricted = readProfile(cwd, base)
    expect(restricted.chatSafe, key).toBe(false)
    expect(restricted.fingerprint).not.toBe(profile.fingerprint)
    expect(restricted.needsCatalog).toBe(true)
    Reflect.deleteProperty(base, key)
  }
})

test("R04-AC4 CLI 제한으로 격리한 설정과 아직 우회 가능한 역할·발신 경로를 구별한다", () => {
  const { cwd, agent, env } = isolated()
  const project = join(cwd, ".omp")
  mkdirSync(agent, { recursive: true })
  mkdirSync(project)
  writeFileSync(
    join(agent, "config.yaml"),
    JSON.stringify({
      modelRoles: { default: "local/alpha", smol: "local/beta", slow: "local/gamma:low" },
      retry: {
        enabled: true,
        modelFallback: true,
        fallbackChains: { "local/alpha": ["local/beta"] },
      },
      contextPromotion: { enabled: true },
      providers: { anthropic: { serverSideFallback: true } },
      images: { describeForTextModels: true },
      mcp: { shared: true },
      magicKeywords: { enabled: true },
      defaultThinkingLevel: "auto",
    }),
  )
  const read = () => readProfile(cwd, env)
  expect(read().chatSafe).toBe(true)
  for (const config of [
    { modelRoles: { smol: ["local/missing", "local/beta"] } },
    { modelRoles: { default: "@slow" } },
    { providers: { custom: { fallback: "other/beta" } } },
    { commands: { custom: ["run"] } },
    { "spotlight.experiment.enabled": true },
    { retry: { enabled: { value: false } } },
  ]) {
    writeFileSync(join(project, "settings.json"), JSON.stringify(config))
    writeFileSync(join(project, "config.yml"), "modelRoles: {default: local/alpha}")
    expect(read().chatSafe, JSON.stringify(config)).toBe(false)
    expect(read().defaultModel).toBe("local/alpha")
  }
})

test("R04-AC4 정적 모델은 이름과 무관하게 허용하되 모델별 발신 우회는 조회만 허용한다", () => {
  const { cwd, agent, env } = isolated()
  mkdirSync(agent, { recursive: true })
  const model = {
    id: "gamma",
    name: "Gamma",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 64000,
    maxTokens: 4096,
    contextPromotionTarget: "localone/huge",
    thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
    compat: { reasoningDisableMode: "none-effort", supportsReasoningEffort: true },
  }
  const provider = {
    type: "vllm",
    baseUrl: "http://127.0.0.1:1/v1",
    api: "openai-completions",
    auth: "none",
    models: [model],
    modelOverrides: { gamma: { maxTokens: 3072 } },
  }
  const read = (settings: object) => {
    writeFileSync(join(agent, "models.yaml"), JSON.stringify({ providers: { localone: settings } }))
    return readProfile(cwd, env)
  }
  const profile = read(provider)
  expect(profile.chatSafe).toBe(true)
  expect(profile.defaultModel).toBeUndefined()
  for (const extra of [
    { fallback: ["localtwo/gamma"] },
    { models: [{ ...model, provider: "localtwo" }] },
    { models: [{ ...model, compat: { routing: "auto" } }] },
    { modelOverrides: { gamma: { transport: "other" } } },
    { models: [{ ...model, thinking: { classifier: "localtwo/judge" } }] },
    { models: [{ ...model, id: "@smol" }] },
  ]) {
    const result = read({ ...provider, ...extra })
    expect(result.chatSafe, JSON.stringify(extra)).toBe(false)
    expect(result.needsCatalog).toBe(false)
  }
})

test("R11-AC1 지정한 agent의 정적 로컬 모델은 허용하고 파일 내용이 달라지면 재검사한다", () => {
  const { cwd, env, home } = isolated()
  const agent = join(home, "custom")
  mkdirSync(agent)
  const read = () => readProfile(cwd, { ...env, PI_CODING_AGENT_DIR: agent })
  writeFileSync(
    join(agent, "config.yml"),
    JSON.stringify({ mcp: { shared: false }, model: { default: "vllm/alpha" } }),
  )
  const models = join(agent, "models.yml")
  const local = (id: string) =>
    JSON.stringify({
      providers: {
        vllm: {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          auth: "none",
          models: [
            {
              id,
              name: "Alpha",
              reasoning: false,
              input: ["text", "image"],
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      },
    })
  writeFileSync(models, local("alpha"))
  const profile = read()
  expect(profile.agent).toBe(agent)
  expect(profile.needsCatalog).toBe(false)
  expect(profile.fingerprint).toBe(read().fingerprint)
  writeFileSync(models, local("other"))
  expect(profile.fingerprint).not.toBe(read().fingerprint)
})

test("R03-AC7 정적 기본 역할은 사용자 yaml/yml, 프로젝트 settings.json, config.yml 순으로 덮어쓴다", () => {
  const { home, cwd, env } = isolated()
  const agent = join(home, ".choice", "agent")
  const project = join(cwd, ".omp")
  mkdirSync(agent, { recursive: true })
  mkdirSync(project)
  const read = () => readProfile(cwd, { ...env, PI_CONFIG_DIR: ".choice" })
  writeFileSync(join(agent, "config.yaml"), "modelRoles: { default: vllm/base }")
  expect(read().defaultModel).toBe("vllm/base")
  expect(read().needsCatalog).toBe(false)
  writeFileSync(join(agent, "config.yml"), "modelRoles: { default: vllm/main }")
  expect(read().defaultModel).toBe("vllm/main")
  writeFileSync(join(project, "settings.json"), '{"modelRoles":{"default":"vllm/legacy"}}')
  expect(read().defaultModel).toBe("vllm/legacy")
  writeFileSync(
    join(project, "config.yml"),
    "modelRoles:\n  default: vllm/project\nretry:\n  fallbackChains: {default: [vllm/main]}\n",
  )
  const selected = read()
  expect(selected.defaultModel).toBe("vllm/project")
  writeFileSync(join(agent, "config.yml"), "modelRoles: { default: vllm/new }")
  expect(read().fingerprint).not.toBe(selected.fingerprint)
})

test("R02-AC6 · R11-AC1 도구와 무관하게 실행될 수 있는 설정 해석기는 기동 전에 차단한다", () => {
  const { agent, cwd, env } = isolated()
  const project = join(cwd, ".omp")
  mkdirSync(agent, { recursive: true })
  mkdirSync(project)
  const command = "!printf INERT"
  const models = join(agent, "models.yaml")
  const settings = join(agent, "config.yml")
  const read = () => readProfile(cwd, env)
  for (const provider of [
    { apiKey: command },
    { headers: { "X-Test": command } },
    { models: [{ id: "alpha", headers: { "X-Test": command } }] },
    { modelOverrides: { alpha: { headers: { "X-Test": command } } } },
    { baseUrl: command },
  ]) {
    writeFileSync(models, JSON.stringify({ providers: { vllm: provider } }))
    expect(read).toThrow(/^denied$/)
  }
  writeFileSync(join(agent, "models.yml"), "providers: {}")
  writeFileSync(settings, 'auth:\n  broker:\n    token: "\\x21printf INERT"')
  writeFileSync(join(project, "config.yml"), "auth: { broker: {} }")
  expect(read).toThrow(/^denied$/)
  writeFileSync(settings, "{}")
  writeFileSync(join(project, "settings.json"), JSON.stringify({ live: { apiKey: command } }))
  expect(read).toThrow(/^denied$/)
})

test("R11-AC1 외부 브로커·변수 참조를 값 조회 없이 차단하고 정적 헤더는 보존한다", () => {
  const { agent, cwd, env } = isolated()
  mkdirSync(agent, { recursive: true })
  const names = Object.defineProperty(env, "TEST_KEY", {
    get: () => {
      throw new Error("credential read")
    },
  })
  const read = () => readProfile(cwd, names)
  const models = join(agent, "models.yml")
  for (const source of [
    "apiKey: TEST_KEY",
    `headers: { X: "\${REF}" }`,
    "baseUrl: ENDPOINT_URL",
    "models: [{id: a, headers: { X: TEST_KEY }}]",
  ]) {
    writeFileSync(models, `providers:\n  vllm:\n    ${source}`)
    expect(read).toThrow(/^unsupported$/)
  }
  writeFileSync(models, "providers: {vllm: {headers: { X: fixed }}}")
  expect(read().agent).toBe(agent)
  writeFileSync(join(agent, "config.yml"), "auth: {broker: { url: BROKER_ENDPOINT }}")
  expect(read).toThrow(/^unsupported$/)
  rmSync(join(agent, "config.yml"))
  const broker = Object.defineProperty(env, "OMP_AUTH_BROKER_TOKEN", {
    get: () => {
      throw new Error("credential read")
    },
  })
  expect(() => readProfile(cwd, broker)).toThrow(/^unsupported$/)
})

test("R12-AC1 프로필 홈은 설정·인증 없이 판정하고 모호한 홈은 기존 판독과 함께 거절한다", () => {
  const { home, cwd, env, agent } = isolated()
  mkdirSync(agent, { recursive: true })
  writeFileSync(join(agent, "config.yml"), "[")
  const redirected = Object.defineProperty({ ...env, PI_CODING_AGENT_DIR: cwd }, "API_KEY", {
    get() {
      throw Error("credential read")
    },
  })
  expect(profileHome(redirected)).toBe(home)
  rmSync(join(agent, "config.yml"))
  for (const input of [
    {},
    { ...env, home },
    { ...env, UserProfile: home },
    { ...env, HOME: cwd },
    { ...env, HOMEDRIVE: cwd.slice(0, 2), HOMEPATH: cwd.slice(2) },
    { ...env, HOMEPATH: undefined },
    { HOME: "../home", USERPROFILE: "../home" },
  ]) {
    expect(() => profileHome(input)).toThrow(/^unsupported$/)
    expect(() => readProfile(cwd, input)).toThrow(/^unsupported$/)
  }
})

test("R02-AC1 상대 경로, 불일치 홈, 별도 프로필과 외부 overlay를 기존 프로필로 간주하지 않는다", () => {
  const { env, home, cwd } = isolated()
  for (const override of [
    { HOME: cwd },
    { HOMEDRIVE: cwd.slice(0, 2), HOMEPATH: cwd.slice(2) },
    { PI_CODING_AGENT_DIR: "../relative" },
    { PI_CODING_AGENT_DIR: "\\\\host\\share" },
    { PI_CONFIG_DIR: home },
    { PI_CONFIG_DIR: ".." },
    { OMP_PROFILE: "other" },
    { PI_CONFIG_FILES: "first.yml;second.yml" },
    { pi_config_files: "lower.yml" },
  ]) {
    expect(() => readProfile(cwd, { ...env, ...override })).toThrow(/^unsupported$/)
  }
  expect(() => readProfile(cwd, {})).toThrow(/^unsupported$/)
  const xdg = join(home, "config")
  mkdirSync(join(xdg, "omp"), { recursive: true })
  expect(() => readProfile(cwd, { ...env, XDG_CONFIG_HOME: xdg })).toThrow(/^unsupported$/)
})

test("R02-AC5 추가 계층·자동 이전은 열지 않고 읽히지 않는 설정은 무시한다", () => {
  const { home, cwd, env, agent } = isolated()
  mkdirSync(agent, { recursive: true })
  mkdirSync(join(cwd, ".omp"))
  const read = () => readProfile(cwd, env)
  const before = read()
  for (const file of [
    join(agent, "auth.json"),
    join(agent, "auth.db"),
    join(cwd, ".env.example"),
    join(cwd, ".omp", ".env"),
  ]) {
    writeFileSync(file, "not a configuration mapping")
  }
  expect(read()).toEqual(before)
  for (const file of [
    join(cwd, ".env"),
    join(home, ".env"),
    join(home, ".omp", ".env"),
    join(agent, ".env"),
    join(agent, "settings.json"),
    join(agent, "models.json"),
  ]) {
    writeFileSync(file, "PI_CONFIG_FILES=other.yml")
    expect(read).toThrow(/^unsupported$/)
    rmSync(file)
  }
})

test("R02-AC5 정션·다중 하드 링크·일반 파일이 아닌 설정·과대 설정을 열지 않는다", () => {
  const { home, env, agent, cwd } = isolated()
  mkdirSync(agent, { recursive: true })
  const read = () => readProfile(cwd, env)
  const junction = join(cwd, ".omp")
  symlinkSync(agent, junction, "junction")
  expect(read).toThrow(/^denied$/)
  rmSync(junction)
  const file = join(agent, "config.yml")
  writeFileSync(file, "modelRoles: {default: vllm/alpha}")
  const alias = join(home, "alias")
  linkSync(file, alias)
  expect(read).toThrow(/^denied$/)
  rmSync(alias)
  writeFileSync(file, " ".repeat(1024 * 1024 + 1))
  expect(read).toThrow(/^unsupported$/)
  rmSync(file)
  mkdirSync(file)
  expect(read).toThrow(/^denied$/)
})

test("R02-AC6 잘못된 태그·별칭·중복 키와 파서가 다르게 읽는 문서는 값 없이 거절한다", () => {
  const { env, agent, cwd } = isolated()
  mkdirSync(agent, { recursive: true })
  const file = join(agent, "config.yml")
  const read = () => readProfile(cwd, env)
  for (const [index, source] of [
    "x: !!str abc",
    "x: !command arg",
    "x: &origin {a: b}\ny: *origin",
    "x: {<<: {a: b}}",
    "x: a\nx: b",
    "---\nx: a\n---\ny: b",
    "%YAML 1.1\n---\nx: y",
    "x: [",
    "x: {__proto__: {a: b}}",
    "x: [1, 2]\nnull: value",
    Buffer.from([0xff]),
  ].entries()) {
    writeFileSync(file, source)
    expect(read, `case ${index}`).toThrow(/^unsupported$/)
  }
  rmSync(file)
  mkdirSync(join(cwd, ".omp"))
  writeFileSync(join(cwd, ".omp", "settings.json"), "modelRoles: {default: vllm/alpha}")
  expect(read).toThrow(/^unsupported$/)
})

test("R11-AC1 정적 제공자와 달리 동적 목록이나 확인할 수 없는 제공자 구조는 열지 않는다", () => {
  const { env, agent, cwd } = isolated()
  mkdirSync(agent, { recursive: true })
  for (const source of [
    "providers: []",
    "providers: { vllm: false }",
    "providers: { vllm: {discovery: {type: openai-models-list}} }",
    "providers: { gateway: {transport: pi-native} }",
    "providers: { vllm: {baseUrl: 'https://'} }",
  ]) {
    writeFileSync(join(agent, "models.yml"), source)
    expect(() => readProfile(cwd, env)).toThrow(/^unsupported$/)
  }
})
