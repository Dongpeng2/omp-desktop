import { createHash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  type FSWatcher,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  watch,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, parse, resolve } from "node:path"
import { DesktopError } from "../ipc"
import { within } from "../paths"

// 모델·역할·추론은 덮어쓰지 않고 인증된 세션의 실제 선택으로 확인한다.
const config = Buffer.from(
  JSON.stringify({
    retry: { enabled: false, modelFallback: false, usageAwareFallback: false },
    contextPromotion: { enabled: false },
    compaction: { enabled: false },
    spotlight: { experiment: { enabled: false } },
    models: { noJudge: true, noSpotlight: true, offline: true },
    interruptMode: "wait",
    magicKeywords: { enabled: false },
    images: { describeForTextModels: false },
    providers: { anthropic: { serverSideFallback: false } },
    mcp: { shared: false, enableProjectConfig: false },
    tools: { commands: false },
    ask: { timeout: 0, notify: "off" },
    advisor: { enabled: false },
    plan: { defaultOnStartup: false },
    skills: { enableSkillCommands: false },
    startup: { checkUpdate: false },
    autoResume: false,
    bash: { enabled: false, direnv: "off" },
    commands: { enableClaudeProject: false, enableOpencodeProject: false },
  }),
)
const name = `${createHash("sha256").update(config).digest("hex")}.json`

function policyIO<T>(read: () => T) {
  try {
    return read()
  } catch {
    throw new DesktopError("profile")
  }
}

function fileKey(stat: BigIntStats) {
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n || stat.size !== BigInt(config.length))
    throw new DesktopError("profile")
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}`
}

export function chatPolicy(userData: string) {
  const { root } = parse(userData)
  if (resolve(userData) !== userData || /^[\\/]{2}/.test(root) || root === userData)
    throw new DesktopError("profile")
  const dir = join(userData, "chat-policy")
  const file = join(dir, name)
  const scope = policyIO(() => {
    const app = directory(within(root, userData.slice(root.length)))
    if (!app) throw new DesktopError("profile")
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 })
    const folder = directory(within(root, dir.slice(root.length)))
    if (!folder || directory(userData) !== app) throw new DesktopError("profile")
    if (!lstatSync(file, { throwIfNoEntry: false }))
      writeFileSync(file, config, { flag: "wx", mode: 0o600 })
    return { app, folder }
  })
  const bytes = Buffer.allocUnsafe(config.length)
  function identity() {
    within(root, file.slice(root.length))
    if (directory(userData) !== scope.app || directory(dir) !== scope.folder)
      throw new DesktopError("profile")
    return fileKey(lstatSync(file, { bigint: true }))
  }
  const original = policyIO(identity)
  function check() {
    policyIO(() => {
      if (identity() !== original) throw new DesktopError("profile")
      const fd = openSync(file, "r")
      try {
        if (
          fileKey(fstatSync(fd, { bigint: true })) !== original ||
          readSync(fd, bytes) !== bytes.length ||
          !bytes.equals(config) ||
          identity() !== original
        )
          throw new DesktopError("profile")
      } finally {
        closeSync(fd)
      }
    })
  }
  check()
  return { args: ["--no-judge", "--no-spotlight", "--no-prewalk", "--config", file], file, check }
}

function key(path: string) {
  return process.platform === "win32" ? path.toLowerCase() : path
}

function directory(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  return stat?.isDirectory() && stat.ino ? `${stat.dev}:${stat.ino}` : undefined
}

export function watchChat(paths: readonly string[], verify: () => void, blocked: () => void) {
  const watchers = new Map<string, { watcher: FSWatcher; names: Map<string, string | undefined> }>()
  let stopped = false
  function close() {
    for (const { watcher } of watchers.values()) watcher.close()
    watchers.clear()
  }
  function stop() {
    stopped = true
    close()
  }
  function fail() {
    if (stopped) return
    stop()
    blocked()
  }
  function observe(path: string, parent: boolean) {
    const dir = dirname(path)
    const id = key(dir)
    // Windows에서는 감시 중인 디렉터리 자체가 이동하면 알림이 오지 않는다.
    if (parent && dir !== dirname(dir)) observe(dir, false)
    let group = watchers.get(id)
    if (!group) {
      let stat = lstatSync(dir, { throwIfNoEntry: false })
      if (!stat && !parent && dir !== dirname(dir)) {
        observe(dir, false)
        stat = lstatSync(dir, { throwIfNoEntry: false })
      }
      if (!stat) return
      if (!stat.isDirectory()) throw new DesktopError("profile")
      const names = new Map<string, string | undefined>()
      const watcher = watch(dir, (event, name) => {
        if (!name) return check(true)
        const entry = key(name)
        if (!names.has(entry)) return
        // Windows의 디렉터리 change는 하위의 무관한 저장에도 발생한다.
        const prior = names.get(entry)
        if (prior && event === "change") {
          try {
            if (directory(join(dir, name)) === prior) return
          } catch {
            return fail()
          }
        }
        check(event === "rename" || !!prior)
      })
      group = { watcher: watcher.on("error", fail), names }
      watchers.set(id, group)
    }
    const name = key(basename(path))
    if (!group.names.has(name)) group.names.set(name, directory(path))
  }
  function check(refresh: boolean) {
    if (stopped) return
    try {
      if (refresh) {
        close()
        for (const path of paths) observe(path, true)
      }
      verify()
    } catch {
      fail()
    }
  }
  check(true)
  return stop
}
