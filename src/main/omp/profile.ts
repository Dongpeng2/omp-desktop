import { createHash } from "node:crypto"
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { join, normalize, parse, relative, sep } from "node:path"
import { isAlias, isMap, isNode, isScalar, parseDocument, visit } from "yaml"
import { DesktopError } from "../ipc"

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

function readFile(path: string) {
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

function parseConfig(bytes: Buffer, name: string, names: Set<string>) {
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
    return doc
  } catch (error) {
    if (error instanceof DesktopError) throw error
    throw new DesktopError("unsupported")
  }
}

export function readProfile(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  agent: string
  fingerprint: string
  defaultModel?: string
  needsCatalog: boolean
} {
  const names = new Set<string>()
  for (const raw of Object.getOwnPropertyNames(env)) {
    const name = raw.toUpperCase()
    if (/^(?:OMP_AUTH_BROKER_.*|OMP_PROFILE|PI_CONFIG_FILES)$/.test(name))
      throw new DesktopError("unsupported")
    if (
      /^(?:USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|PI_CODING_AGENT_DIR|PI_CONFIG_DIR|XDG_CONFIG_HOME)$/.test(
        name,
      ) &&
      (names.has(name) || env[name] === undefined)
    )
      throw new DesktopError("unsupported")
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
  const config = env.PI_CONFIG_DIR ?? ".omp"
  if (!config || /[\\/]|[. ]$/.test(config) || config.trim() !== config)
    throw new DesktopError("unsupported")
  const root = local(join(home, config))
  const agent = local(env.PI_CODING_AGENT_DIR ?? join(root, "agent"))
  const project = join(local(cwd), ".omp")
  const xdg = local(env.XDG_CONFIG_HOME ?? join(home, ".config"))
  const hash = createHash("sha256").update(agent).update("\0").update(cwd)
  try {
    checkDirectories([root, agent, project, xdg])
    // 19.6.0은 CLI 설정을 병합하기 전에 dotenv로 프로필과 overlay를 바꿀 수 있다.
    // 비밀을 포함할 수 있으므로 본문은 읽지 않는다.
    for (const dir of [home, root, agent, cwd]) {
      if (lstatSync(join(dir, ".env"), { throwIfNoEntry: false }))
        throw new DesktopError("unsupported")
    }
    if (lstatSync(join(xdg, "omp"), { throwIfNoEntry: false }))
      throw new DesktopError("unsupported")
    let defaultModel: string | undefined
    function load(dir: string, name: string) {
      const path = join(dir, name)
      const bytes = readFile(path)
      if (!bytes) return false
      hash.update(`\0${path}\0${bytes.length}\0`).update(bytes)
      const doc = parseConfig(bytes, name, names)
      if (name.startsWith("models.")) {
        const providers = doc.get("providers")
        if (providers !== undefined) {
          if (!isMap(providers)) throw new DesktopError("unsupported")
          for (const { value } of providers.items) {
            if (!isMap(value) || value.has("discovery") || value.has("transport"))
              throw new DesktopError("unsupported")
          }
        }
      } else {
        if (doc.hasIn(["auth", "broker", "url"]) || doc.hasIn(["auth.broker.url"]))
          throw new DesktopError("unsupported")
        const role = doc.getIn(["modelRoles", "default"])
        if (role !== undefined)
          defaultModel = typeof role === "string" && role.trim() ? role.trim() : undefined
      }
      return true
    }
    function loadGlobal(name: string, legacy: string) {
      if (load(agent, `${name}.yml`) || load(agent, `${name}.yaml`)) return true
      if (lstatSync(join(agent, legacy), { throwIfNoEntry: false }))
        throw new DesktopError("unsupported")
      return false
    }
    loadGlobal("config", "settings.json")
    load(project, "settings.json")
    load(project, "config.yml")
    const models = loadGlobal("models", "models.json")
    return {
      agent,
      fingerprint: hash.digest("hex"),
      ...(defaultModel && { defaultModel }),
      needsCatalog: !models && !defaultModel,
    }
  } catch (error) {
    if (error instanceof DesktopError) throw error
    throw new DesktopError("io")
  }
}
