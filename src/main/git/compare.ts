import { type ExecFileOptions, execFile } from "node:child_process"
import {
  type BigIntStats,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from "node:fs"
import { mkdtemp, open } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { setTimeout } from "node:timers/promises"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { Comparison, type Version } from "./comparison"
import { parseChanges } from "./selection"

type Command = { executable: string; args: string[]; options: ExecFileOptions }
export type Launcher = (cwd: string) => Command

const empty = Buffer.alloc(0)
const allowed = [
  "PATH",
  "SystemRoot",
  "LC_ALL",
  "GIT_CEILING_DIRECTORIES",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_TERMINAL_PROMPT",
  "GCM_INTERACTIVE",
  "GIT_ALLOW_PROTOCOL",
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "GIT_ATTR_NOSYSTEM",
]
const diff = [
  "diff",
  "--no-index",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--text",
  "--diff-algorithm=myers",
  "--no-indent-heuristic",
  "-U3",
  "--",
  "a",
  "b",
]

function check(ok: unknown): asserts ok {
  if (!ok) throw new DesktopError("unsupported")
}

function run(cwd: string, home: string, { executable, args, options }: Command) {
  const { env, timeout = 30_000, maxBuffer = 16 * 1024 * 1024 } = options
  check(
    isAbsolute(executable) &&
      !/^[\\/]{2}/.test(executable) &&
      options.shell === false &&
      options.cwd === cwd,
  )
  check(args.includes("--no-optional-locks") && args.includes("--no-lazy-fetch"))
  check(env && Object.keys(env).every((name) => allowed.includes(name)))
  check(
    env.GIT_CEILING_DIRECTORIES === dirname(cwd) &&
      env.GIT_CONFIG_NOSYSTEM === "1" &&
      env.GIT_CONFIG_GLOBAL === "/dev/null" &&
      env.GIT_ALLOW_PROTOCOL === "" &&
      env.GIT_TERMINAL_PROMPT === "0",
  )
  check(
    Number.isSafeInteger(timeout) &&
      timeout > 0 &&
      Number.isSafeInteger(maxBuffer) &&
      maxBuffer > 0,
  )
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  execFile(
    executable,
    [...args, ...diff],
    {
      cwd,
      shell: false,
      windowsHide: true,
      encoding: "buffer",
      timeout: Math.min(timeout, 30_000),
      maxBuffer: Math.min(maxBuffer, 16 * 1024 * 1024),
      env: { ...env, HOME: home, XDG_CONFIG_HOME: home, USERPROFILE: home, GIT_ATTR_NOSYSTEM: "1" },
    },
    (error, stdout, stderr) => {
      if (
        stderr.length ||
        (error ? error.code !== 1 || error.killed || error.signal || !stdout.length : stdout.length)
      ) {
        reject(new DesktopError("unsupported"))
      } else resolve(stdout)
    },
  )
  return promise
}

type Owned = { path: string; stat: BigIntStats }

function verify({ path, stat }: Owned) {
  const actual = lstatSync(path, { bigint: true })
  check(
    actual.ino &&
      actual.ino === stat.ino &&
      actual.dev === stat.dev &&
      actual.birthtimeNs === stat.birthtimeNs,
  )
  if (stat.isDirectory()) check(actual.isDirectory() && !readdirSync(path).length)
  else
    check(
      actual.isFile() &&
        actual.nlink === 1n &&
        actual.size === stat.size &&
        actual.mtimeNs === stat.mtimeNs,
    )
  check(realpathSync.native(path) === path)
}

function directory(path: string) {
  const root = inspectRoot(path)
  check(root.displayPath === path)
  return root.identity
}

export async function scratch(folder: string, prefix: "compare-" | "candidate-") {
  check(!/^[\\/]{2}/.test(folder))
  const parent = directory(folder)
  check(!readdirSync(folder).some((name) => /^\.git(?:attributes)?$/i.test(name)))
  const cwd = await mkdtemp(join(folder, prefix))
  const identity = directory(cwd)
  function guard() {
    check(directory(folder) === parent && directory(cwd) === identity)
  }
  async function remove(file?: Owned) {
    for (let attempt = 0; ; attempt++) {
      guard()
      if (file) verify(file)
      try {
        if (file?.stat.isFile()) unlinkSync(file.path)
        else rmdirSync(file?.path ?? cwd)
        return
      } catch (error) {
        if (attempt >= 2 || !(error instanceof Error && "code" in error && error.code === "EBUSY"))
          throw error
        await setTimeout(25)
      }
    }
  }
  return { cwd, guard, remove }
}

async function isolated(folder: string, a: Buffer, b: Buffer, gitCommand: Launcher) {
  // A zero-diff parse applies the same text and resource limits before writing either input.
  parseChanges(a, a, empty)
  parseChanges(b, b, empty)
  const { cwd, guard, remove } = await scratch(folder, "compare-")
  const files: Owned[] = []
  async function save(name: string, bytes: Buffer) {
    guard()
    const path = join(cwd, name)
    const handle = await open(path, "wx", 0o600)
    try {
      const file = { path, stat: await handle.stat({ bigint: true }) }
      files.push(file)
      verify(file)
      try {
        await handle.writeFile(bytes)
      } finally {
        file.stat = await handle.stat({ bigint: true })
      }
      check(file.stat.size === BigInt(bytes.length))
    } finally {
      await handle.close()
    }
  }
  try {
    await save("a", a)
    await save("b", b)
    guard()
    const home = join(cwd, "home")
    mkdirSync(home, 0o700)
    const stat = lstatSync(home, { bigint: true })
    check(stat.isDirectory())
    files.push({ path: home, stat })
    const command = gitCommand(cwd)
    guard()
    check(readdirSync(cwd).length === files.length)
    for (const file of files) verify(file)
    return await run(cwd, home, command)
  } finally {
    const results = await Promise.allSettled(files.map(remove))
    check(results.every((result) => result.status === "fulfilled"))
    await remove()
  }
}

let active = 0

export async function compare(
  folder: string,
  before: Version,
  after: Version,
  gitCommand: Launcher,
): Promise<Comparison> {
  if (active >= 2) throw new DesktopError("busy")
  active++
  let stdout: Buffer
  try {
    stdout = await isolated(folder, before?.bytes ?? empty, after?.bytes ?? empty, gitCommand)
  } catch {
    throw new DesktopError("unsupported")
  } finally {
    active--
  }
  return new Comparison(before, after, stdout)
}
