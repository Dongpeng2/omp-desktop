import { isDeepStrictEqual } from "node:util"
import { isMap, isScalar, type YAMLMap } from "yaml"
import { catalogSchema, type Model } from "../../shared/catalog"
import type { ModelChoice } from "../../shared/chat"
import { DesktopError } from "../ipc"
import { parseConfig, readProfile } from "./profile"

const roles = ["default", "smol", "slow", "plan", "advisor"] as const
const selector = /^([\w.-]+)\/([\w.-]+(?:\/[\w.-]+)*)(:low)?$/
type Role = (typeof roles)[number]
type Layer = { configYml?: Buffer; configYaml?: boolean; settingsJson?: boolean }
type Layers = { global: Layer; project: Layer }
type Selection = ModelChoice & { thinking?: "low" }
type Projection = Record<Role, Selection | "unset" | "unknown" | "unavailable">

function ambiguous(layer: Layer) {
  return layer.configYaml || layer.settingsJson
}

function selection(raw: unknown, models: readonly Model[]): Projection[Role] {
  if (raw === undefined) return "unset"
  if (typeof raw !== "string") return "unknown"
  const match = selector.exec(raw)
  if (!match) return "unknown"
  const [, provider, id, low] = match
  let model: Model | undefined
  for (const candidate of models) {
    if (candidate.provider !== provider) continue
    if (low && candidate.id === `${id}:low`) return "unknown"
    if (candidate.id !== id) continue
    if (model) return "unknown"
    model = candidate
  }
  if (!model) return "unavailable"
  if (!catalogSchema.shape.models.element.safeParse(model).success || (low && !model.reasoning))
    return "unknown"
  return low
    ? { provider: model.provider, id: model.id, thinking: "low" }
    : { provider: model.provider, id: model.id }
}

function project(models: readonly Model[], get?: (role: Role) => unknown) {
  const result = {} as Projection
  for (const role of roles) result[role] = get ? selection(get(role), models) : "unknown"
  return result
}

export function readRecordedRoles(
  cwd: string,
  expectedFingerprint: string,
  models: readonly Model[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const recorded: Partial<Record<keyof Layers, unknown>> = {}
  const profile = readProfile(cwd, env, recorded)
  if (profile.fingerprint !== expectedFingerprint) throw new DesktopError("conflict")

  function layer(map: unknown) {
    const result = {} as Record<Role, Selection | "unknown" | "unset">
    const values = models.length && isMap(map) ? map : undefined
    const absent = models.length && map === undefined ? "unset" : "unknown"
    for (const role of roles) {
      const value = values ? selection(values.get(role), models) : absent
      result[role] = value === "unavailable" ? "unknown" : value
    }
    return result
  }
  return { global: layer(recorded.global), project: layer(recorded.project) }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function parseLayer(bytes: Buffer, names: Set<string>) {
  if (bytes.length > 1024 * 1024) throw new DesktopError("unsupported")
  return parseConfig(bytes, "config.yml", names, true)
}

export function projectModelRoles(
  layers: Layers,
  observed: unknown,
  models: readonly Model[],
  env: NodeJS.ProcessEnv,
) {
  const names = new Set(Object.getOwnPropertyNames(env).map((key) => key.toUpperCase()))
  function layer(source: Layer) {
    if (ambiguous(source)) return project(models)
    const { configYml } = source
    try {
      const map = configYml && parseLayer(configYml, names).doc.get("modelRoles")
      if (map === undefined) return project(models, () => undefined)
      if (isMap(map)) return project(models, (role) => map.get(role))
    } catch {
      // 읽지 못한 설정은 미지정과 구별하고 원문은 남기지 않는다.
    }
    return project(models)
  }
  const value =
    record(observed) && observed.key === "modelRoles" && observed.type === "record"
      ? observed.value
      : undefined
  const merged = record(value)
    ? project(models, (role) => (Object.hasOwn(value, role) ? value[role] : undefined))
    : project(models)
  if (names.has("PI_SMOL_MODEL")) merged.smol = "unknown"
  if (names.has("PI_SLOW_MODEL")) merged.slow = "unknown"
  if (names.has("PI_PLAN_MODEL")) merged.plan = "unknown"
  return { global: layer(layers.global), project: layer(layers.project), merged }
}

function change(text: string, map: YAMLMap, role: Role, value: string) {
  let indent: string | undefined
  let last = 0
  let target: { start: number; end: number; replacement: string } | undefined
  for (const { key, value: node } of map.items) {
    if (
      !isScalar(key) ||
      !key.range ||
      !isScalar(node) ||
      !node.range ||
      typeof node.value !== "string" ||
      (roles.some((name) => name === key.value) && !selector.test(node.value)) ||
      /[\r\n]/.test(text.slice(key.range[0], node.range[1]))
    )
      throw new DesktopError("unsupported")
    const line = text.lastIndexOf("\n", key.range[0] - 1) + 1
    const spaces = text.slice(line, key.range[0])
    indent ??= spaces
    if (!/^ +$/.test(spaces) || indent !== spaces) throw new DesktopError("unsupported")
    const [start, end] = node.range
    last = end
    if (key.value === role) {
      const quote = node.type === "QUOTE_SINGLE" ? "'" : node.type === "QUOTE_DOUBLE" ? '"' : ""
      target = { start, end, replacement: `${quote}${value}${quote}` }
    }
  }
  if (target) return target
  const newline = text.indexOf("\n", last)
  if (!indent || newline < 0) throw new DesktopError("unsupported")
  const eol = text[newline - 1] === "\r" ? "\r\n" : "\n"
  return { start: newline + 1, end: newline + 1, replacement: `${indent}${role}: ${value}${eol}` }
}

export function modelRoleCandidate(
  layers: Layers,
  scope: keyof Layers,
  role: Role,
  choice: ModelChoice & { thinking?: string },
  models: readonly Model[],
) {
  if (
    (scope !== "global" && scope !== "project") ||
    ambiguous(layers.global) ||
    ambiguous(layers.project) ||
    !roles.includes(role)
  )
    throw new DesktopError("unsupported")
  const bytes = layers[scope].configYml
  if (!bytes) throw new DesktopError("unsupported")
  const { provider, id, thinking } = choice
  const value = `${provider}/${id}${thinking === undefined ? "" : `:${thinking}`}`
  const selected = selection(value, models)
  if (
    typeof selected === "string" ||
    selected.provider !== provider ||
    selected.id !== id ||
    selected.thinking !== thinking
  )
    throw new DesktopError("unsupported")

  const names = new Set<string>()
  const { text, doc } = parseLayer(bytes, names)
  const map = doc.get("modelRoles")
  if (!isMap(map) || map.flow) throw new DesktopError("unsupported")
  const { start, end, replacement } = change(text, map, role, value)

  // YAML 범위는 UTF-16 기준이며 parseConfig의 디코더는 맨 앞 BOM을 제거한다.
  const bom = bytes.length !== Buffer.byteLength(text) ? "\uFEFF" : ""
  const prefix = bom + text.slice(0, start)
  const suffix = text.slice(end)
  const next = Buffer.from(prefix + replacement + suffix)
  const before = Buffer.byteLength(prefix)
  const after = Buffer.byteLength(suffix)
  if (
    !next.subarray(0, before).equals(bytes.subarray(0, before)) ||
    !next.subarray(next.length - after).equals(bytes.subarray(bytes.length - after))
  )
    throw new DesktopError("unsupported")
  const checked = parseLayer(next, names)
  doc.setIn(["modelRoles", role], value)
  if (!isDeepStrictEqual(doc.toJS(), checked.doc.toJS())) throw new DesktopError("unsupported")
  return next
}
