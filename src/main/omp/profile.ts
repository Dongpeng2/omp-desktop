import { createHash, type Hash } from "node:crypto"
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { join, normalize, parse, relative, sep } from "node:path"
import { type Document, isAlias, isMap, isNode, isScalar, isSeq, parseDocument, visit } from "yaml"
import { DesktopError } from "../ipc"
import { inspectRoot, type Root } from "../paths"

const windows = process.platform === "win32"
const device = /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

function local(path: string) {
  const prefix = windows ? /^[a-z]:[\\/]/i : /^\//
  if (
    !prefix.test(path) ||
    path
      .replace(prefix, "")
      .split(/[\\/]/)
      .some((part) => /[\p{Cc}<>:"|?*]|[. ]$/u.test(part) || device.test(part))
  )
    throw new DesktopError("unsupported")
  return normalize(path)
}

function checkDirectories(paths: string[]) {
  const checked = new Set<string>()
  for (const dir of paths) {
    let current = parse(dir).root
    for (const part of dir.slice(current.length).split(sep)) {
      current = join(current, part)
      if (checked.has(current)) continue
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (!stat) break
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DesktopError("denied")
      checked.add(current)
    }
  }
}

function readFile(path: string, hash: Hash) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) throw new DesktopError("denied")
  if (stat.size > 1024n * 1024n) throw new DesktopError("unsupported")
  if (relative(path, realpathSync.native(path))) throw new DesktopError("denied")
  const fd = openSync(path, "r")
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new DesktopError("conflict")
    const bytes = Buffer.alloc(Number(stat.size))
    if (readSync(fd, bytes) !== bytes.length) throw new DesktopError("conflict")
    const after = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (
      !after ||
      stat.dev !== after.dev ||
      stat.ino !== after.ino ||
      stat.ctimeNs !== after.ctimeNs ||
      stat.mtimeNs !== after.mtimeNs ||
      stat.size !== after.size
    )
      throw new DesktopError("conflict")
    hash.update(`\0${path}\0${stat.dev}:${stat.ino}\0${bytes.length}\0`).update(bytes)
    return bytes
  } finally {
    closeSync(fd)
  }
}

function staticValue(node: unknown, names: Set<string>) {
  if (!isScalar(node) || typeof node.value !== "string") throw new DesktopError("unsupported")
  const value = node.value.trim()
  if (value.startsWith("!")) throw new DesktopError("denied")
  if (names.has(value.toUpperCase()) || /^(?:[A-Z_][A-Z_\d]*|env:.*)$|\$[({\w]|`|%\w+%/.test(value))
    throw new DesktopError("unsupported")
  return value
}

export function parseConfig(bytes: Buffer, name: string, names: Set<string>, roleLayer = false) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    if (/^%/m.test(text)) throw new DesktopError("unsupported")
    if (name.endsWith(".json")) JSON.parse(text)
    // parseDocument는 진단을 반환한다. silent는 두 번째 문서도 무시하므로 금지한다.
    const doc = parseDocument(text, { logLevel: "error", prettyErrors: false, uniqueKeys: false })
    if (doc.errors.length || doc.warnings.length || (doc.contents && !isMap(doc.contents)))
      throw new DesktopError("unsupported")
    visit(doc, (key, node, path) => {
      if (path.length > 64 || isAlias(node) || (isNode(node) && (node.tag || node.anchor)))
        throw new DesktopError("unsupported")
      if (
        key !== "key" &&
        isScalar(node) &&
        typeof node.value === "string" &&
        node.value.trimStart().startsWith("!")
      )
        throw new DesktopError("denied")
      if (!isMap(node)) return
      // YAML의 기본 중복 검사 대신 키가 많은 설정도 선형으로 검사한다.
      const seen = new Set<string>()
      for (const pair of node.items) {
        if (!isScalar(pair.key) || typeof pair.key.value !== "string")
          throw new DesktopError("unsupported")
        const field = pair.key.value
        if (roleLayer && node === doc.contents && field.startsWith("modelRoles."))
          throw new DesktopError("unsupported")
        if (seen.has(field) || /^(?:<<|__proto__|constructor|prototype)$/.test(field))
          throw new DesktopError("unsupported")
        seen.add(field)
        if (/(^|\.)headers$/.test(field)) {
          if (!isMap(pair.value)) throw new DesktopError("unsupported")
          for (const header of pair.value.items) staticValue(header.value, names)
        }
        if (/(^|\.)(apiKey|baseUrl|token|url)$/.test(field)) {
          const value = staticValue(pair.value, names)
          if (/(?:url|Url)$/.test(field) && (!/^https?:\/\//i.test(value) || !URL.canParse(value)))
            throw new DesktopError("unsupported")
        }
      }
    })
    return { doc, text }
  } catch (error) {
    if (error instanceof DesktopError) throw error
    throw new DesktopError("unsupported")
  }
}

// 19.6.0: --config로 고정하거나 실제 모델·추론 선택으로 재확인하는 항목만 허용한다.
// 맵 병합과 배열 결합 때문에 승자뿐 아니라 읽히는 모든 설정 층을 검사한다.
const pinned: Record<string, string[]> = {
  "": ["autoResume", "interruptMode", "defaultThinkingLevel", "modelRoleStorage"],
  model: ["default"],
  retry: [
    "enabled",
    "modelFallback",
    "usageAwareFallback",
    "maxRetries",
    "baseDelayMs",
    "fallbackOn",
  ],
  contextPromotion: ["enabled"],
  compaction: ["enabled"],
  spotlight: [],
  "spotlight.experiment": ["enabled"],
  models: ["noJudge", "noSpotlight", "offline"],
  magicKeywords: ["enabled"],
  images: ["describeForTextModels"],
  providers: [],
  "providers.anthropic": ["serverSideFallback"],
  mcp: ["shared", "enableProjectConfig"],
  tools: ["commands"],
  advisor: ["enabled"],
  plan: ["defaultOnStartup"],
  skills: ["enableSkillCommands"],
  startup: ["checkUpdate"],
  bash: ["enabled", "direnv"],
  commands: ["enableClaudeProject", "enableOpencodeProject"],
}

function fields(node: unknown, valid: (key: string, value: unknown) => boolean) {
  return (
    isMap(node) &&
    node.items.every(
      ({ key, value }) => isScalar(key) && typeof key.value === "string" && valid(key.value, value),
    )
  )
}

function explicitModel(node: unknown) {
  return (
    isScalar(node) &&
    typeof node.value === "string" &&
    /^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*(?::[\w-]+)?$/.test(node.value)
  )
}

function safeSettings(node: unknown, section = ""): boolean {
  return fields(node, (key, value) => {
    if (key.includes(".")) return false
    if (!section && key === "modelRoles") return fields(value, (_, role) => explicitModel(role))
    if (section === "retry" && key === "fallbackChains")
      return fields(value, (_, chain) => isSeq(chain) && chain.items.every(explicitModel))
    if (isScalar(value)) return pinned[section]?.includes(key) === true
    const child = section ? `${section}.${key}` : key
    return Object.hasOwn(pinned, child) && safeSettings(value, child)
  })
}

// models.yml은 --config가 대체하지 않는다. headers·apiKey·baseUrl은 parseConfig에서
// 실행형 값과 환경 참조를 거른 뒤이며 여기서는 발신 경로를 바꾸는 구조만 구분한다.
const modelId = /^[\w.-]+(?:\/[\w.-]+)*(?::[\w.-]+)?$/
function safeModel(node: unknown, override: boolean) {
  if (!isMap(node) || node.has("id") === override) return false
  return fields(node, (key, value) => {
    if (key === "id")
      return isScalar(value) && typeof value.value === "string" && modelId.test(value.value)
    if (key === "input") return isSeq(value) && value.items.every(isScalar)
    if (key === "headers") return true
    if (key === "contextPromotionTarget") return explicitModel(value)
    if (key === "thinking")
      return fields(value, (name, setting) =>
        name === "efforts"
          ? isSeq(setting) && setting.items.every(isScalar)
          : (name === "mode" || name === "defaultLevel") && isScalar(setting),
      )
    if (key === "compat")
      return fields(
        value,
        (name, setting) =>
          (name === "reasoningDisableMode" || name === "supportsReasoningEffort") &&
          isScalar(setting),
      )
    if (key === "cost")
      return fields(value, (_, amount) => isScalar(amount) && typeof amount.value === "number")
    return (
      /^(?:name|api|reasoning|contextWindow|maxContextWindow|maxTokens)$/.test(key) &&
      isScalar(value)
    )
  })
}

function safeProvider(name: unknown, provider: unknown) {
  if (!isScalar(name) || typeof name.value !== "string" || !/^[\w.-]+$/.test(name.value))
    return false
  return fields(provider, (key, value) => {
    if (key === "models")
      return isSeq(value) && value.items.every((model) => safeModel(model, false))
    if (key === "modelOverrides")
      return fields(value, (id, model) => modelId.test(id) && safeModel(model, true))
    if (key === "headers") return true
    return /^(?:type|name|api|apiKey|auth|authHeader|baseUrl)$/.test(key) && isScalar(value)
  })
}

export type RecordedFile = { doc: Document; text: string }
export type Recorded = Partial<Record<"global" | "project", RecordedFile & { bytes: Buffer }>>

export function readRecordedProfile<T>(
  cwd: string,
  expectedFingerprint: string,
  env: NodeJS.ProcessEnv,
  project: (file: RecordedFile | undefined) => T,
) {
  const recorded: Recorded = {}
  const profile = readProfile(cwd, env, recorded)
  if (profile.fingerprint !== expectedFingerprint) throw new DesktopError("conflict")
  return { global: project(recorded.global), project: project(recorded.project) }
}

function profileEnvironment(env: NodeJS.ProcessEnv, recorded?: Recorded) {
  let chatSafe = true
  const names = new Set<string>()
  for (const raw of Object.getOwnPropertyNames(env)) {
    const name = raw.toUpperCase()
    if (/^(?:OMP_AUTH_BROKER_.*|OMP_PROFILE|PI_CONFIG_FILES)$/.test(name))
      throw new DesktopError("unsupported")
    if (recorded && /^(?:PI|OMP)_(?:.*_)?MODEL$/.test(name)) throw new DesktopError("unsupported")
    if (
      /^(?:USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|PI_CODING_AGENT_DIR|PI_CONFIG_DIR|XDG_CONFIG_HOME)$/.test(
        name,
      ) &&
      (names.has(name) || env[name] === undefined)
    )
      throw new DesktopError("unsupported")
    // PI_*_MODEL과 PI_SPOTLIGHT_EXPERIMENT는 --config보다 우선한다.
    // 확인된 실행 환경 외에는 값(인증 정보 포함)을 읽지 않고 관리 조회만 허용한다.
    if (
      (/^(PI|OMP|STENCIL)_/.test(name) &&
        !/^(?:PI_(?:CONFIG_DIR|CODING_AGENT_DIR|NO_TITLE|NO_PTY|NATIVES_DIR)|OMP_DAEMON_(?:DIR|IDLE_GRACE_MS))$/.test(
          name,
        )) ||
      /_(?:BASE_URL|API_BASE|ENDPOINT_URL)$/.test(name)
    )
      chatSafe = false
    names.add(name)
  }
  const selected = windows ? env.USERPROFILE : env.HOME
  if (!selected) throw new DesktopError("unsupported")
  const home = local(selected)
  const other = windows ? env.HOME : env.USERPROFILE
  const drive = env.HOMEDRIVE ?? ""
  const path = env.HOMEPATH ?? ""
  if (
    (other !== undefined && relative(home, local(other))) ||
    ((drive || path) && relative(home, local(drive + path)))
  )
    throw new DesktopError("unsupported")
  return { home, names, chatSafe }
}

export function profileHome(env: NodeJS.ProcessEnv): string {
  return profileEnvironment(env).home
}

// 기록의 크기 제한과 사용자 홈을 확정할 수 없는 경우를 구분한다.
export function projectHome(root: Root) {
  for (const home of [process.env.USERPROFILE, process.env.HOME]) {
    if (home && !relative(home, root.displayPath)) throw new DesktopError("denied")
  }
  let home: string
  let identity: string
  try {
    home = profileHome(process.env)
    identity = inspectRoot(home).identity
  } catch (error) {
    if (error instanceof DesktopError) throw new DesktopError("profile")
    throw error
  }
  if (identity === root.identity) throw new DesktopError("denied")
  return home
}

export function readProfile(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  recorded?: Recorded,
): {
  agent: string
  fingerprint: string
  defaultModel?: string
  needsCatalog: boolean
  chatSafe: boolean
  watched: string[]
} {
  const { home, names, chatSafe: safe } = profileEnvironment(env, recorded)
  let chatSafe = safe
  const config = env.PI_CONFIG_DIR ?? ".omp"
  if (!config || /[\\/]|[. ]$/.test(config) || config.trim() !== config)
    throw new DesktopError("unsupported")
  const root = local(join(home, config))
  const agent = local(env.PI_CODING_AGENT_DIR ?? join(root, "agent"))
  const project = join(local(cwd), ".omp")
  const xdg = local(env.XDG_CONFIG_HOME ?? join(home, ".config"))
  if (
    recorded &&
    (config !== ".omp" || agent !== join(root, "agent") || xdg !== join(home, ".config"))
  )
    throw new DesktopError("unsupported")
  const hash = createHash("sha256").update(`${agent}\0${cwd}\0${root}\0${xdg}`)
  const watched = [root, agent, project, xdg]
  function watch(dir: string, name: string) {
    const file = join(dir, name)
    watched.push(file)
    return file
  }
  try {
    checkDirectories(watched)
    if (recorded) {
      for (const dir of [home, cwd]) {
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
          throw new DesktopError("conflict")
      }
    }
    // 19.6.0은 CLI 설정을 병합하기 전에 dotenv로 프로필과 overlay를 바꿀 수 있다.
    // 비밀을 포함할 수 있으므로 본문은 읽지 않는다.
    for (const dir of [home, root, agent, cwd]) {
      if (lstatSync(watch(dir, ".env"), { throwIfNoEntry: false }))
        throw new DesktopError("unsupported")
    }
    if (lstatSync(watch(xdg, "omp"), { throwIfNoEntry: false }))
      throw new DesktopError("unsupported")
    let defaultModel: string | undefined
    function load(path: string, source: "global" | "project" | "models") {
      const bytes = readFile(path, hash)
      if (!bytes) return false
      const file = parseConfig(bytes, path, names, !!recorded && source !== "models")
      const { doc } = file
      if (source === "models") {
        if (doc.contents && !fields(doc.contents, (key) => key === "providers")) chatSafe = false
        const providers = doc.get("providers")
        if (providers !== undefined) {
          if (!isMap(providers)) throw new DesktopError("unsupported")
          for (const { key, value } of providers.items) {
            if (!isMap(value) || value.has("discovery") || value.has("transport"))
              throw new DesktopError("unsupported")
            if (!safeProvider(key, value)) chatSafe = false
          }
        }
      } else {
        if (doc.hasIn(["auth", "broker", "url"]) || doc.hasIn(["auth.broker.url"]))
          throw new DesktopError("unsupported")
        if (doc.contents && !safeSettings(doc.contents)) chatSafe = false
        // 지문에 반영한 원본과 파싱 결과만 투영에 쓰고 프로필에는 보관하지 않는다.
        if (recorded) recorded[source] = { ...file, bytes }
        const role = doc.getIn(["modelRoles", "default"])
        if (role !== undefined)
          defaultModel = typeof role === "string" && role.trim() ? role.trim() : undefined
      }
      return true
    }
    function loadGlobal(name: "models" | "config", legacy: string) {
      const yml = watch(agent, `${name}.yml`)
      const yaml = watch(agent, `${name}.yaml`)
      const json = watch(agent, legacy)
      const source = name === "models" ? "models" : "global"
      if (load(yml, source) || load(yaml, source)) return true
      if (lstatSync(json, { throwIfNoEntry: false })) throw new DesktopError("unsupported")
      return false
    }
    if (recorded) {
      for (const dir of [agent, project]) {
        for (const name of ["config.yaml", "settings.json"]) {
          if (lstatSync(watch(dir, name), { throwIfNoEntry: false }))
            throw new DesktopError("unsupported")
        }
      }
      load(watch(agent, "config.yml"), "global")
    } else {
      loadGlobal("config", "settings.json")
      load(watch(project, "settings.json"), "project")
    }
    load(watch(project, "config.yml"), "project")
    const models = loadGlobal("models", "models.json")
    return {
      agent,
      watched,
      chatSafe,
      fingerprint: hash.update(chatSafe ? "\0chat" : "\0catalog").digest("hex"),
      ...(defaultModel && { defaultModel }),
      needsCatalog: !models && !defaultModel,
    }
  } catch (error) {
    if (error instanceof DesktopError) throw error
    throw new DesktopError("io")
  }
}
