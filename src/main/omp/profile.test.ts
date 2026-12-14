import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { readProfile } from "./profile"

function isolated() {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-profile-"))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, "작업")
  mkdirSync(cwd)
  const env = { HOME: home, USERPROFILE: home }
  return { home, cwd, env, agent: join(home, ".omp", "agent") }
}

test("R02-AC1 · R11-AC1 기본 모델이 없는 사용자 홈은 관리 조회에 허용하고 생성하지 않는다", () => {
  const { cwd, env, agent } = isolated()
  const profile = readProfile(cwd, env)
  expect(profile.agent).toBe(agent)
  expect(profile.defaultModel).toBeUndefined()
  expect(profile.needsCatalog).toBe(true)
  expect(existsSync(agent)).toBe(false)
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
