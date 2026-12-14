import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { DesktopError } from "../ipc"
import { directory, file, read, stamp, verifyCandidate } from "../protection/git-index"
import { validateName } from "../protection/objects"
import { gitCommand } from "./command"
import { type Launcher, scratch } from "./compare"
import { decodeIndex } from "./flags"
import { parseChanges } from "./selection"

type Request = {
  // 호출자가 작업 위치와 분리된 전용 NTFS 폴더를 확인한다.
  folder: string
  gitCommand: Launcher
  signal?: AbortSignal
  format: "sha1" | "sha256"
  original: Buffer | undefined
  path: string
  desired: { mode: string; bytes: Buffer } | null
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new DesktopError("unsupported")
}

// Git for Windows 2.55.0.windows.3. cmd의 래퍼만 종료하면 실제 Git이 잠금을 계속 쓸 수 있다.
function oraclePath() {
  const { OMP_TEST_GIT: configured, RUNNER_TEMP: root } = process.env
  if (configured === undefined) return String.raw`C:\Program Files\Git\mingw64\bin\git.exe`
  if (
    !root ||
    !/^[A-Za-z]:\\/.test(root) ||
    root !== resolve(root) ||
    configured !== join(root, "MinGit-2.55.0.3", "mingw64", "bin", "git.exe")
  )
    throw new Error("Invalid oracle path")
  let parent = configured.slice(0, 3)
  for (const part of dirname(configured).slice(3).split("\\")) {
    parent = join(parent, part)
    directory(parent)
  }
  return configured
}
export const directGit = oraclePath()
const expectedGit = "1a0043555d254618f2d56c936c3d9a1fbfb878bc878416a133c346bc7835eda9"

function verifyGit(previous: string | undefined) {
  const stat = lstatSync(directGit, { bigint: true })
  check(
    process.arch === "x64" &&
      stat.isFile() &&
      stat.ino &&
      stat.size === 4383048n &&
      realpathSync.native(directGit) === directGit,
  )
  const version = stamp(stat)
  if (previous) check(version === previous)
  else check(createHash("sha256").update(read(directGit, stat)).digest("hex") === expectedGit)
  return version
}

async function run(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
  input?: Buffer | string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const child = spawn(directGit, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
  // 취소·시간 초과·오류로 종료를 요청해도 close 전에는 임시 자료를 정리하지 않는다.
  const { promise: closed, resolve } = Promise.withResolvers<number | null>()
  child.once("close", resolve)
  let failed = false
  function stop() {
    if (failed) return
    failed = true
    child.kill()
  }
  const chunks: Buffer[] = []
  let size = 0
  child.on("error", stop)
  child.stdout?.on("error", stop).on("data", (chunk: Buffer) => {
    size += chunk.length
    if (size > 1024) stop()
    else chunks.push(chunk)
  })
  child.stderr?.on("error", stop).on("data", stop)
  const timer = setTimeout(stop, timeout)
  signal?.addEventListener("abort", stop, { once: true })
  child.stdin?.on("error", stop).end(input)
  if (signal?.aborted) stop()
  const code = await closed
  clearTimeout(timer)
  signal?.removeEventListener("abort", stop)
  check(!failed && !signal?.aborted && code === 0)
  return chunks.length > 1 ? Buffer.concat(chunks, size) : (chunks[0] ?? Buffer.alloc(0))
}

function bounded(path: string, max: number) {
  const stat = file(path)
  check(stat.size <= max)
  return read(path, stat)
}

function validatePath(path: string) {
  check(path.length < 32768 && Buffer.byteLength(path) < 32768)
  for (const part of path.split("/")) {
    validateName(part)
    check(!/~\d+(?:\.|$)/.test(part))
  }
}

async function generate({
  folder,
  gitCommand: launch,
  format,
  original,
  path,
  desired,
  signal,
}: Request) {
  signal?.throwIfAborted()
  check(process.platform === "win32" && /^[A-Z]:\\/i.test(folder))
  check(format === "sha1" || format === "sha256")
  validatePath(path)
  let tracked = false
  if (original) {
    check(original.length >= 12 && original.readUInt32BE(8) <= 10_000)
    for (const entry of decodeIndex(original, format)) {
      check(!entry.stage)
      validatePath(entry.relativePath)
      if (entry.relativePath === path) {
        check(!entry.skip && !entry.assume && (!entry.intent || desired))
        tracked = true
      }
    }
  }
  const digest = original && createHash("sha256").update(original).digest()
  let copy: Buffer | undefined
  let target = null
  if (desired) {
    const { mode, bytes } = desired
    check(mode === "100644" || mode === "100755")
    parseChanges(bytes, bytes, Buffer.alloc(0))
    target = {
      mode,
      oid: createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
    }
  } else check(tracked)
  const { cwd: root, guard, remove } = await scratch(folder, "candidate-")
  const cwd = join(root, "work")
  const admin = join(root, "admin")
  const index = join(root, "index")
  const config = join(admin, "config")
  const head = join(admin, "HEAD")
  const dirs = new Map<string, BigIntStats>()
  // 직접 만든 관리 파일은 열린 핸들의 ID로 고정한다. Git이 교체하는 index와 잠금만 이름으로 한정한다.
  const allowed = new Map<string, BigIntStats | null>()
  function inspect() {
    guard()
    const files = []
    for (const parent of [root, ...dirs.keys()]) {
      const stat = dirs.get(parent)
      if (stat) check(directory(parent) === `${stat.dev}:${stat.ino}`)
      for (const name of readdirSync(parent)) {
        const path = join(parent, name)
        if (dirs.has(path)) continue
        const owned = allowed.get(path)
        check(owned !== undefined)
        const current = file(path)
        if (owned) {
          check(
            current.dev === owned.dev &&
              current.ino === owned.ino &&
              current.birthtimeNs === owned.birthtimeNs,
          )
        }
        files.push({ path, stat: current })
      }
    }
    return files
  }
  const version = format === "sha256" ? 1 : 0
  const expectedHead = Buffer.from("ref: refs/heads/main\n")
  const expectedConfig = Buffer.from(
    `${version ? "[extensions]\n\tobjectformat = sha256\n" : ""}[core]\n\trepositoryformatversion = ${version}\n\tfilemode = false\n\tbare = true\n\tsymlinks = false\n\tignorecase = true\n`,
  )
  function pristine() {
    check(inspect().length === allowed.size)
    if (allowed.has(config)) check(bounded(config, 1024).equals(expectedConfig))
    if (allowed.has(head)) check(bounded(head, 128).equals(expectedHead))
  }
  function createMetadata(path: string, bytes: Buffer) {
    signal?.throwIfAborted()
    const fd = openSync(path, "wx", 0o600)
    try {
      allowed.set(path, fstatSync(fd, { bigint: true }))
      check(inspect().length === allowed.size)
      signal?.throwIfAborted()
      writeFileSync(fd, bytes)
    } finally {
      closeSync(fd)
    }
    pristine()
  }
  let checkedBinary: string | undefined
  async function git(command: string[], input: Buffer | string) {
    const requested = launch(cwd)
    const trusted = gitCommand(cwd)
    const { args, options } = trusted
    const { timeout } = requested.options
    check(timeout && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= options.timeout)
    options.timeout = timeout
    check(isDeepStrictEqual(requested, trusted))
    args.push("--no-replace-objects", "--literal-pathspecs", "-c", "core.ignorecase=false")
    args.push(`--git-dir=${admin}`, `--work-tree=${cwd}`)
    const env = {
      ...options.env,
      HOME: cwd,
      XDG_CONFIG_HOME: cwd,
      USERPROFILE: cwd,
      GIT_INDEX_FILE: index,
    }
    pristine()
    const update = command[0] === "update-index"
    if (original && update) {
      const fd = openSync(index, "wx", 0o600)
      allowed.set(index, null)
      try {
        writeFileSync(fd, original)
      } finally {
        closeSync(fd)
      }
      copy = bounded(index, original.length)
      check(digest && createHash("sha256").update(copy).digest().equals(digest))
    }
    if (update) allowed.set(index, null).set(`${index}.lock`, null)
    args.push(...command)
    checkedBinary = verifyGit(checkedBinary)
    const output = await run(args, cwd, env, timeout, input, signal)
    if (update) allowed.delete(`${index}.lock`)
    pristine()
    return output
  }
  try {
    guard()
    for (const name of [
      "work",
      "admin",
      "admin/objects",
      "admin/objects/info",
      "admin/objects/pack",
      "admin/refs",
      "admin/refs/heads",
      "admin/refs/tags",
    ]) {
      const path = join(root, name)
      mkdirSync(path, 0o700)
      const stat = lstatSync(path, { bigint: true })
      check(directory(path) === `${stat.dev}:${stat.ino}`)
      dirs.set(path, stat)
    }
    pristine()
    createMetadata(config, expectedConfig)
    createMetadata(head, expectedHead)
    if (target && desired) {
      const hash = await git(["hash-object", "--no-filters", "--stdin"], desired.bytes)
      check(hash.equals(Buffer.from(`${target.oid}\n`)))
    }
    const oid = target?.oid ?? null
    const entry = `${target?.mode ?? "0"} ${oid ?? "0".repeat(format === "sha1" ? 40 : 64)}\t${path}\0`
    check(!(await git(["update-index", "-z", "--index-info"], entry)).length)
    const bytes = bounded(index, 16 * 1024 * 1024)
    check(!original || copy?.equals(original))
    verifyCandidate(original, bytes, format, path, target)
    return { bytes, oid }
  } finally {
    for (const file of inspect()) await remove(file)
    for (const [path, stat] of Array.from(dirs).reverse()) await remove({ path, stat })
    await remove()
  }
}

export async function candidate(request: Request) {
  try {
    const result = await generate(request)
    request.signal?.throwIfAborted()
    return result
  } catch {
    throw new DesktopError("unsupported")
  }
}
