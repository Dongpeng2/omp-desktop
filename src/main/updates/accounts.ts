import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative } from "node:path"
import { app, type safeStorage } from "electron"
import { z } from "zod"
import { validToken } from "../../shared/consent"
import { githubLogin, updateAccount } from "../../shared/updates"
import { DesktopError } from "../ipc"
import { inspectRoot, within } from "../paths"
import type { Auth } from "./github"

const binding = updateAccount
  .extend({
    id: z.int().positive(),
    expiresAt: z.int().positive().max(8_640_000_000_000_000).optional(),
    token: z.string().refine(validToken).optional(),
  })
  .refine((value) => (value.source === "token") === (value.token !== undefined))
export type Binding = z.infer<typeof binding>

const purpose = {
  purpose: "desktop-update-read",
  schemaVersion: 1,
  repositoryId: 1495813601,
} as const
const envelope = z.strictObject({
  purpose: z.literal(purpose.purpose),
  schemaVersion: z.literal(purpose.schemaVersion),
  repositoryId: z.literal(purpose.repositoryId),
  binding,
})
type Encryption = Pick<
  typeof safeStorage,
  "isEncryptionAvailable" | "encryptString" | "decryptString"
>

const limit = 16 * 1024

async function gh(args: string[]) {
  if (process.platform !== "win32") throw new DesktopError("unsupported")
  const programFiles = "C:\\Program Files"
  const target = "GitHub CLI\\gh.exe"
  const executable = within(programFiles, target)
  if (relative(join(programFiles, target), executable)) throw new DesktopError("denied")
  const env = {
    SystemRoot: "C:\\Windows",
    USERPROFILE: app.getPath("home"),
    APPDATA: app.getPath("appData"),
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_TELEMETRY: "0",
    NO_COLOR: "1",
  }
  if (![env.USERPROFILE, env.APPDATA].every((path) => /^[a-z]:\\/i.test(path)))
    throw new DesktopError("denied")

  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const child = execFile(
    executable,
    args,
    {
      cwd: dirname(executable),
      env,
      shell: false,
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: limit,
      encoding: "buffer",
    },
    (error, stdout, stderr) => {
      if (error) reject(new DesktopError(error.killed ? "timeout" : "disconnected"))
      else resolve(stdout.toString())
      stdout.fill(0)
      stderr.fill(0)
    },
  )
  child.stdin?.end()
  return promise
}

async function checkCli() {
  // 계정 지정과 구조화된 상태 조회를 지원하는 검증 버전부터 허용한다.
  try {
    const version = /^gh version 2\.(\d+)\.\d+(?:\s|$)/.exec(await gh(["--version"]))
    if (Number(version?.[1]) >= 97) return
  } catch (error) {
    if (error instanceof DesktopError && error.code === "denied") throw error
  }
  throw new DesktopError("unsupported")
}

export async function accounts(): Promise<string[]> {
  await checkCli()
  try {
    const output = await gh([
      "auth",
      "status",
      "--hostname",
      "github.com",
      "--json",
      "hosts",
      "--jq",
      '[.hosts["github.com"][]? | select(.state == "success") | .login]',
    ])
    const names = z.array(githubLogin).max(100).parse(JSON.parse(output))
    const unique = new Map<string, string>()
    for (const name of names) {
      const key = name.toLowerCase()
      if (!unique.has(key)) unique.set(key, name)
    }
    return [...unique.values()]
  } catch (error) {
    throw error instanceof DesktopError ? error : new DesktopError("unsupported")
  }
}

export async function credentials({
  source,
  login,
  token,
}: Pick<Binding, "source" | "login" | "token">): Promise<Auth> {
  if (!githubLogin.safeParse(login).success) throw new DesktopError("invalid")
  if (source === "token" && token && validToken(token)) return { source, token }
  if (source !== "gh" || token !== undefined) throw new DesktopError("invalid")

  await checkCli()
  try {
    const output = await gh(["auth", "token", "--hostname", "github.com", "--user", login])
    const selected = output.replace(/\r?\n$/, "")
    if (!validToken(selected) && !/^(?:gh[opu]_[a-zA-Z0-9_]{20,240}|[a-f0-9]{40})$/.test(selected))
      throw new DesktopError("disconnected")
    return { source, token: selected }
  } catch (error) {
    throw error instanceof DesktopError ? error : new DesktopError("disconnected")
  }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && b.nlink === 1n
}

function sameVersion(a: BigIntStats | undefined, b: BigIntStats | undefined) {
  return a && b ? sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs : a === b
}

function read(path: string, stat: BigIntStats) {
  if (!stat.size || stat.size > limit) throw new DesktopError("conflict")
  const fd = openSync(path, "r")
  try {
    if (!sameVersion(stat, fstatSync(fd, { bigint: true }))) throw new DesktopError("conflict")
    const size = Number(stat.size)
    const bytes = Buffer.alloc(size + 1)
    if (readSync(fd, bytes) !== size) throw new DesktopError("conflict")
    return bytes.subarray(0, size)
  } finally {
    closeSync(fd)
  }
}

export class AccountStore {
  private readonly path: string
  private readonly root: string
  private previous?: BigIntStats

  constructor(
    private readonly directory: string,
    private readonly encryption: Encryption,
  ) {
    this.path = join(directory, "desktop-update.bin")
    this.root = inspectRoot(directory).identity
  }

  private inspect(path = this.path) {
    const parent = inspectRoot(this.directory)
    if (
      parent.identity !== this.root ||
      relative(this.directory, parent.displayPath) ||
      !lstatSync(this.directory).isDirectory()
    )
      throw new DesktopError("conflict")
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (
      stat &&
      (!stat.isFile() ||
        !stat.ino ||
        stat.nlink !== 1n ||
        relative(path, realpathSync.native(path)))
    )
      throw new DesktopError("conflict")
    return stat
  }

  load(): Binding | undefined {
    try {
      const stat = this.inspect()
      this.previous = stat
      if (!stat) return
      if (process.platform !== "win32" || !this.encryption.isEncryptionAvailable())
        throw new DesktopError("disconnected")
      const bytes = read(this.path, stat)
      const value = this.encryption.decryptString(bytes)
      const data = envelope.parse(JSON.parse(value))
      if (
        JSON.stringify(data) !== value ||
        bytes.includes(data.binding.token ?? purpose.purpose) ||
        !sameVersion(stat, this.inspect())
      )
        throw new DesktopError("disconnected")
      return data.binding
    } catch {
      throw new DesktopError("disconnected")
    }
  }

  private protect(value: Binding) {
    const parsed = binding.safeParse(value)
    if (!parsed.success) throw new DesktopError("invalid")
    try {
      if (process.platform !== "win32" || !this.encryption.isEncryptionAvailable())
        throw new DesktopError("disconnected")
      const text = JSON.stringify({ ...purpose, binding: parsed.data })
      const bytes = this.encryption.encryptString(text)
      if (
        !bytes.length ||
        bytes.length > limit ||
        this.encryption.decryptString(bytes) !== text ||
        bytes.includes(parsed.data.token ?? purpose.purpose)
      )
        throw new DesktopError("disconnected")
      return bytes
    } catch {
      throw new DesktopError("disconnected")
    }
  }

  save(value: Binding): void {
    const bytes = this.protect(value)
    const temp = `${this.path}.${randomUUID()}.tmp`
    let owned: BigIntStats | undefined
    try {
      if (!sameVersion(this.previous, this.inspect())) throw new DesktopError("conflict")
      const fd = openSync(temp, "wx", 0o600)
      try {
        owned = fstatSync(fd, { bigint: true })
        writeFileSync(fd, bytes)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      const stat = this.inspect(temp)
      if (
        !stat ||
        !sameFile(owned, stat) ||
        !read(temp, stat).equals(bytes) ||
        !sameVersion(stat, this.inspect(temp)) ||
        !sameVersion(this.previous, this.inspect())
      )
        throw new DesktopError("conflict")
      renameSync(temp, this.path)
      this.previous = stat
    } catch (error) {
      try {
        const other = owned && this.inspect(temp)
        if (owned && other && sameFile(owned, other)) unlinkSync(temp)
      } catch {
        // 경로가 바뀌면 다른 파일까지 지우지 않는다.
      }
      throw error instanceof DesktopError ? error : new DesktopError("io")
    }
  }

  clear(): void {
    try {
      if (!sameVersion(this.previous, this.inspect())) throw new DesktopError("conflict")
      if (this.previous) unlinkSync(this.path)
      this.previous = undefined
    } catch (error) {
      throw error instanceof DesktopError ? error : new DesktopError("io")
    }
  }
}
