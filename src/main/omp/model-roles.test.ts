import { expect, test } from "vitest"
import { modelRoleCandidate, projectModelRoles } from "./model-roles"

const alpha = { provider: "vllm", id: "alpha" }
const gamma = { provider: "vllm", id: "gamma" }
const models = [
  { ...alpha, provider: "other", name: "같은 이름", reasoning: false },
  { ...alpha, name: "같은 이름", reasoning: false },
  { ...gamma, name: "비공개 표시명", reasoning: true },
]

function observed(value: unknown) {
  return { key: "modelRoles", type: "record", description: "비공개 설명", value }
}

test("R11-AC5 원본 두 층과 조회한 병합값에서 다섯 역할의 정확한 후보만 남긴다", () => {
  const global = {
    configYml: Buffer.from("modelRoles:\n  default: other/alpha\n  custom: private\n"),
  }
  const project = {
    configYml: Buffer.from("modelRoles:\n  default: vllm/gone\n  plan: vllm/alpha"),
  }
  const merged = observed({
    default: "gone/alpha",
    smol: "vllm/alpha",
    slow: "vllm/gamma:low",
    plan: ["vllm/gone", "vllm/alpha"],
    advisor: "private",
    custom: "private",
  })
  expect(projectModelRoles({ global, project }, merged, models, {})).toStrictEqual({
    global: {
      default: { provider: "other", id: "alpha" },
      smol: "unset",
      slow: "unset",
      plan: "unset",
      advisor: "unset",
    },
    project: {
      default: "unavailable",
      smol: "unset",
      slow: "unset",
      plan: alpha,
      advisor: "unset",
    },
    merged: {
      default: "unavailable",
      smol: alpha,
      slow: { ...gamma, thinking: "low" },
      plan: "unknown",
      advisor: "unknown",
    },
  })
})

test("R11-AC5 환경으로 덮인 역할은 값에 접근하지 않고 병합 결과만 확인 불가로 표시한다", () => {
  const env = {}
  for (const name of ["pi_smol_model", "PI_SLOW_MODEL", "PI_PLAN_MODEL"]) {
    Object.defineProperty(env, name, {
      get() {
        throw new Error("환경 값 조회 금지")
      },
    })
  }
  const global = { configYml: Buffer.from("modelRoles:\n  smol: vllm/alpha") }
  const merged = observed({ default: "vllm/alpha", smol: "vllm/alpha", slow: "vllm/gamma" })
  const view = projectModelRoles({ global, project: {} }, merged, models, env)
  expect(view.global.smol).toEqual(alpha)
  expect(view.merged).toStrictEqual({
    default: alpha,
    smol: "unknown",
    slow: "unknown",
    plan: "unknown",
    advisor: "unset",
  })
})

test("R11-AC5 출처와 모델이 모호하거나 조회에 실패하면 대체 후보를 표시하지 않는다", () => {
  const configYml = Buffer.from("modelRoles:\n  default: vllm/alpha")
  const layers = {
    global: { configYml, configYaml: true },
    project: { configYml, settingsJson: true },
  }
  const merged = observed({
    default: "vllm/alpha",
    smol: "vllm/alpha:low",
    slow: "vllm/gamma:low",
    plan: "vllm/gamma:auto",
    advisor: "vllm/gamma:medium",
  })
  const ambiguous = [
    ...models,
    { ...alpha, name: "중복", reasoning: true },
    { ...gamma, id: "gamma:low", name: "접미사와 같은 ID", reasoning: true },
  ]
  const unknown = {
    default: "unknown",
    smol: "unknown",
    slow: "unknown",
    plan: "unknown",
    advisor: "unknown",
  }
  expect(projectModelRoles(layers, merged, ambiguous, {})).toStrictEqual({
    global: unknown,
    project: unknown,
    merged: unknown,
  })
  for (const invalid of [
    undefined,
    observed([]),
    { ...merged, key: "other" },
    { ...merged, type: "string" },
  ]) {
    expect(projectModelRoles(layers, invalid, models, {}).merged).toStrictEqual(unknown)
  }
})

test.each(["", "'", '"'])(
  "R11-AC5 전역 역할 한 값만 바꾸고 BOM·따옴표·주석·사용자 키와 다른 층을 보존한다 (%#)",
  (quote) => {
    const prefix = `\uFEFF# 한글 𐐀\r\nmodelRoles:  # 역할\r\n  custom: vllm/alpha\r\n  'slow':   ${quote}`
    const suffix = `${quote}  # 설명\r\n  smol: vllm/alpha\r\nmodelRoleStorage: global`
    const before = Buffer.from(`${prefix}vllm/alpha${suffix}`)
    const other = Buffer.from("modelRoles:\n  slow: other/alpha\n")
    const layers = { global: { configYml: Buffer.from(before) }, project: { configYml: other } }
    const next = modelRoleCandidate(layers, "global", "slow", { ...gamma, thinking: "low" }, models)
    expect(next).toEqual(Buffer.from(`${prefix}vllm/gamma:low${suffix}`))
    expect(layers.global.configYml).toEqual(before)
    expect(other).toEqual(Buffer.from("modelRoles:\n  slow: other/alpha\n"))
  },
)

test.each([
  ["project", "default", "\n"],
  ["global", "smol", "\r\n"],
  ["global", "plan", "\n"],
  ["project", "advisor", "\r\n"],
] as const)(
  "R11-AC5 %s에 %s 항목을 마지막 항목과 같은 들여쓰기·줄 끝으로 추가한다",
  (scope, role, eol) => {
    const prefix = `modelRoles:\n    custom: vllm/gone\n    slow: vllm/gamma:low # 유지${eol}`
    const suffix = "# 다음 설정\nmodelRoleStorage: project\n"
    const layer = { configYml: Buffer.from(prefix + suffix) }
    const layers = { global: {}, project: {}, [scope]: layer }
    const next = modelRoleCandidate(layers, scope, role, alpha, models)
    expect(next).toEqual(Buffer.from(`${prefix}    ${role}: vllm/alpha${eol}${suffix}`))
  },
)

test("R11-AC5 저장 대상이 없거나 설정 출처가 겹치면 어느 층에도 후보를 만들지 않는다", () => {
  const configYml = Buffer.from("modelRoles:\n  default: vllm/alpha\n")
  const global = { configYml }
  for (const layers of [
    { global: {}, project: global },
    { global: { configYml, configYaml: true }, project: {} },
    { global, project: { configYml, settingsJson: true } },
    { global, project: { configYaml: true } },
  ]) {
    expect(() => modelRoleCandidate(layers, "global", "default", gamma, models)).toThrow(
      /^unsupported$/,
    )
  }
})

test("R11-AC5 정확한 제공자·ID와 지원하는 추론만 허용하고 사용자 역할은 덮지 않는다", () => {
  const configYml = Buffer.from("modelRoles:\n  default: vllm/gone\n  custom: other/alpha\n")
  const layers = { global: { configYml }, project: {} }
  const long = { ...gamma, id: "a".repeat(1025), name: "긴 ID", reasoning: false }
  const catalog = [...models, long]
  for (const choice of [
    { ...alpha, provider: "VLLM" },
    { ...alpha, id: "같은 이름" },
    { ...alpha, thinking: "low" },
    { ...gamma, thinking: "auto" },
    { ...gamma, thinking: "high" },
    { ...gamma, id: "gamma:low" },
    long,
  ]) {
    expect(() => modelRoleCandidate(layers, "global", "default", choice, catalog)).toThrow(
      /^unsupported$/,
    )
  }
  // @ts-expect-error 런타임의 사용자 정의 키도 거부한다.
  expect(() => modelRoleCandidate(layers, "global", "custom", gamma, models)).toThrow(
    /^unsupported$/,
  )
  expect(modelRoleCandidate(layers, "global", "default", alpha, models)).toEqual(
    Buffer.from("modelRoles:\n  default: vllm/alpha\n  custom: other/alpha\n"),
  )
})

test.each([
  "modelRoleStorage: global\n",
  "modelRoles:\n",
  "modelRoles: {}\n",
  "modelRoles: {default: vllm/alpha}\n",
  "modelRoles:\n  default: vllm/alpha\n  default: vllm/gamma\n",
  "modelRoles:\n  default: vllm/alpha\nmodelRoles.default: other/alpha\n",
  "modelRoles:\n  default: [vllm/alpha]\n",
  "modelRoles:\n  default: vllm/alpha\n  custom: [vllm/gamma]\n",
  "modelRoles:\n  default: |-\n    vllm/alpha\n",
  'modelRoles:\n  default: "vllm/\\\n    alpha"\n',
  "modelRoles:\n  default: null\n",
  "modelRoles:\n  default: vllm/alpha:auto\n",
  "modelRoles:\n  default: !!str vllm/alpha\n",
  "modelRoles:\n  default: &a vllm/alpha\n  custom: *a\n",
  "modelRoles:\n  <<: {default: vllm/alpha}\n",
  "modelRoles:\n  default: vllm/alpha\n---\nprivate: value\n",
  "modelRoles:\n  smol: vllm/alpha",
  "modelRoles:\n  smol: vllm/alpha\n   advisor: vllm/gamma\n",
])("R11-AC5 모호하거나 복잡한 YAML은 편집하지 않는다 (%#)", (text) => {
  const project = { configYml: Buffer.from(text) }
  expect(() =>
    modelRoleCandidate({ global: {}, project }, "project", "default", gamma, models),
  ).toThrow(/^unsupported$/)
  expect(project.configYml).toEqual(Buffer.from(text))
})

test("R11-AC5 잘못된 UTF-8과 프로필 한도를 초과하는 결과를 거부한다", () => {
  const source = Buffer.from("modelRoles:\n  default: vllm/alpha\n#")
  const invalid = Buffer.concat([source, Buffer.from([0xff])])
  const full = Buffer.alloc(1024 * 1024, "x")
  source.copy(full)
  for (const configYml of [invalid, full]) {
    const layers = { global: { configYml }, project: {} }
    expect(() => modelRoleCandidate(layers, "global", "slow", gamma, models)).toThrow(
      /^unsupported$/,
    )
  }
})
