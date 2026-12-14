import { createHash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { DesktopError } from "../ipc"
import { directory, file, read, verifyCandidate } from "../protection/git-index"
import { validateName } from "../protection/objects"
import { gitCommand, run } from "./command"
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
  const allowed = new Set<string>()
  // update-index는 잠금 파일을 rename한다. 파일 번호 대신 상위 폴더 ID와 정확한 이름을 고정한다.
  function inspect() {
    guard()
    const files = []
    for (const parent of [root, ...dirs.keys()]) {
      const stat = dirs.get(parent)
      if (stat) check(directory(parent) === `${stat.dev}:${stat.ino}`)
      for (const name of readdirSync(parent)) {
        const path = join(parent, name)
        if (dirs.has(path)) continue
        check(allowed.has(path))
        files.push({ path, stat: file(path) })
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
    if (allowed.has(config)) {
      check(bounded(config, 1024).equals(expectedConfig))
      check(bounded(head, 128).equals(expectedHead))
    }
  }
  async function git(command: string[], outputs: string[], input?: Buffer | string) {
    const requested = launch(cwd)
    const trusted = gitCommand(cwd)
    const { executable, args, options } = trusted
    const { timeout } = requested.options
    check(timeout && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= options.timeout)
    options.timeout = timeout
    check(isDeepStrictEqual(requested, trusted))
    args.push("--no-replace-objects", "--literal-pathspecs", "-c", "core.ignorecase=false")
    if (command[0] !== "init") args.push(`--git-dir=${admin}`, `--work-tree=${cwd}`)
    const env = {
      ...options.env,
      HOME: cwd,
      XDG_CONFIG_HOME: cwd,
      USERPROFILE: cwd,
      GIT_INDEX_FILE: index,
    }
    pristine()
    if (original && command[0] === "update-index") {
      const fd = openSync(index, "wx", 0o600)
      allowed.add(index)
      try {
        writeFileSync(fd, original)
      } finally {
        closeSync(fd)
      }
      copy = bounded(index, original.length)
      check(digest && createHash("sha256").update(copy).digest().equals(digest))
    }
    for (const path of outputs) allowed.add(path).add(`${path}.lock`)
    const output = await run(
      { executable, args, options: { ...options, env, maxBuffer: 1024 } },
      command,
      input,
      signal,
    )
    for (const path of outputs) allowed.delete(`${path}.lock`)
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
    const init = await git(
      ["init", "-q", "--bare", "--template=", `--object-format=${format}`, "-b", "main", admin],
      [config, head],
    )
    check(!init.length)
    if (target && desired) {
      const hash = await git(["hash-object", "--no-filters", "--stdin"], [], desired.bytes)
      check(hash.equals(Buffer.from(`${target.oid}\n`)))
    }
    const oid = target?.oid ?? null
    const entry = `${target?.mode ?? "0"} ${oid ?? "0".repeat(format === "sha1" ? 40 : 64)}\t${path}\0`
    check(!(await git(["update-index", "-z", "--index-info"], [index], entry)).length)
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
