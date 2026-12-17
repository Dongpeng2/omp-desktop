import { type ExecFileOptions, execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { isDeepStrictEqual, promisify } from "node:util"
import { gitCommand } from "../git/command"
import { decodeRawIndex, type RawIndex } from "../git/flags"
import { DesktopError } from "../ipc"
import { inspectRoot, type Root, within } from "../paths"
import { type Objects, separate, validateName } from "./objects"
import type { IndexRef } from "./types"

export function verify(root: Root) {
  const actual = inspectRoot(root.displayPath)
  if (
    actual.displayPath !== root.displayPath ||
    actual.rootKey !== root.rootKey ||
    actual.identity !== root.identity
  )
    throw new DesktopError("stale")
}

export function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false, bigint: true })
}

export function directory(path: string) {
  const stat = present(path)
  if (!stat?.isDirectory() || !stat.ino || realpathSync.native(path) !== path)
    throw new DesktopError("denied")
  return `${stat.dev}:${stat.ino}`
}

export function file(path: string, stat = present(path)) {
  if (!stat?.isFile() || !stat.ino || stat.nlink !== 1n || realpathSync.native(path) !== path)
    throw new DesktopError("denied")
  return stat
}

export function stamp(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.nlink}:${stat.size}:${stat.mode}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.birthtimeNs}`
}

export function read(path: string, expected: BigIntStats) {
  if (expected.size > 0x7fffffffn) throw new DesktopError("unsupported")
  const fd = openSync(path, "r")
  try {
    const initial = stamp(expected)
    if (stamp(fstatSync(fd, { bigint: true })) !== initial) throw new DesktopError("conflict")
    const bytes = readFileSync(fd)
    if (
      BigInt(bytes.length) !== expected.size ||
      stamp(fstatSync(fd, { bigint: true })) !== initial
    )
      throw new DesktopError("conflict")
    return bytes
  } finally {
    closeSync(fd)
  }
}

function pointer(base: string, name: string, prefix = "") {
  const path = join(base, name)
  const stat = file(path)
  if (stat.size > 128 * 1024) throw new DesktopError("denied")
  const value = utf8.decode(read(path, stat)).replace(/\r?\n$/, "")
  if (!value.startsWith(prefix) || /[\p{Cc}]/u.test(value)) throw new DesktopError("denied")
  const raw = value.slice(prefix.length).replaceAll("/", sep)
  const target = resolve(base, raw)
  if (raw !== target && raw !== relative(base, target)) throw new DesktopError("denied")
  return target
}

export function metadataTree(path: string, budget?: { left: number }): boolean {
  directory(path)
  let empty = true
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (budget && --budget.left < 0) throw new DesktopError("unsupported")
    if (entry.name.endsWith(".lock")) throw new DesktopError("conflict")
    if (entry.name.endsWith(".promisor")) throw new DesktopError("unsupported")
    const child = join(path, entry.name)
    if (entry.isDirectory()) empty = metadataTree(child, budget) && empty
    else {
      file(child)
      empty = false
    }
  }
  return empty
}

function looseObjects(common: string, ids: Map<string, string>) {
  const db = join(common, "objects")
  const checked = new Map<string, boolean>()
  for (const oid of ids.keys()) {
    const fanout = join(db, oid.slice(0, 2))
    if (!checked.has(fanout)) {
      const exists = !!present(fanout)
      if (exists) directory(fanout)
      checked.set(fanout, exists)
    }
    if (!checked.get(fanout)) continue
    const path = join(fanout, oid.slice(2))
    const stat = present(path)
    if (stat) file(path, stat)
  }
}

export function location(root: Root, repository: Root, budget?: { left: number }) {
  verify(repository)
  const common = join(repository.displayPath, ".git")
  const commonIdentity = directory(common)
  if (present(join(common, "commondir"))) throw new DesktopError("denied")
  let admin = common
  let adminIdentity = commonIdentity
  if (root.identity !== repository.identity) {
    admin = pointer(root.displayPath, ".git", "gitdir: ")
    if (
      dirname(admin) !== join(common, "worktrees") ||
      within(common, relative(common, admin)) !== admin
    )
      throw new DesktopError("denied")
    adminIdentity = directory(admin)
    if (
      pointer(admin, "commondir") !== common ||
      pointer(admin, "gitdir") !== join(root.displayPath, ".git")
    )
      throw new DesktopError("denied")
  }
  const db = join(common, "objects")
  const database = directory(db)
  const noRefs = metadataTree(join(common, "refs"), budget)
  for (const path of [join(db, "pack"), join(db, "info"), join(common, "info")])
    if (present(path)) metadataTree(path, budget)
  for (const name of ["packed-refs", "shallow"]) {
    const path = join(common, name)
    if (present(path)) file(path)
  }
  for (const name of ["alternates", "http-alternates"])
    if (present(join(db, "info", name))) throw new DesktopError("unsupported")
  if (present(join(admin, "config.worktree")) || present(join(common, "config.worktree")))
    throw new DesktopError("unsupported")
  const config = stamp(file(join(common, "config")))
  const head = stamp(file(join(admin, "HEAD")))
  const path = join(admin, "index")
  const stat = present(path)
  const index = stat && stamp(file(path, stat))
  for (const name of readdirSync(admin)) {
    if (
      /\.lock$|^(?:MERGE_HEAD|MERGE_AUTOSTASH|AUTO_MERGE|CHERRY_PICK_HEAD|REVERT_HEAD|REBASE_HEAD|BISECT_START|rebase-apply|rebase-merge|sequencer)$/i.test(
        name,
      )
    )
      throw new DesktopError("conflict")
    // split-index는 읽기만 해도 공유 파일의 접근 시각을 갱신할 수 있다.
    if (/^(?:sharedindex\.|next-index-)/i.test(name)) throw new DesktopError("unsupported")
  }
  return { common, commonIdentity, admin, adminIdentity, config, head, database, index, noRefs }
}

const run = promisify(execFile)
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
type Entries = Extract<IndexRef, { git: true }>["entries"]

// 저장소를 열기 전에 중립 위치에서 Git 자체 파서로 경계와 관련된 설정만 읽는다.
async function configFormat(common: string, neutral: string) {
  if (present(join(neutral, ".git"))) throw new DesktopError("denied")
  const { executable, args, options } = gitCommand(neutral)
  const keys =
    "^(include(if)?\\.|extensions\\.|core\\.(repositoryformatversion|bare|worktree|splitindex|sparsecheckout|attributesfile|excludesfile)$|remote\\..*\\.promisor$)"
  const { stdout } = await run(
    executable,
    [
      ...args,
      "config",
      "--no-includes",
      `--file=${join(common, "config")}`,
      "--null",
      "--get-regexp",
      keys,
    ],
    options,
  )
  let format = "sha1"
  for (const item of stdout.split("\0")) {
    if (
      !item ||
      /^core\.repositoryformatversion\n[01]$/.test(item) ||
      /^core\.(bare|splitindex|sparsecheckout)\n(false|no|off|0)$/i.test(item)
    )
      continue
    if (item === "extensions.objectformat\nsha256") format = "sha256"
    else if (item === "extensions.objectformat\nsha1") format = "sha1"
    else throw new DesktopError("unsupported")
  }
  return format
}

function symbolicHead(admin: string, oidLength: number) {
  const path = join(admin, "HEAD")
  const stat = file(path)
  if (stat.size > 128 * 1024) throw new DesktopError("denied")
  const value = utf8.decode(read(path, stat)).replace(/\r?\n$/, "")
  if (value.length === oidLength && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value)) return false
  if (!value.startsWith("ref: refs/heads/")) throw new DesktopError("denied")
  const branch = value.slice("ref: refs/heads/".length)
  if (/\.{2}|@\{|[ ~^[]/u.test(branch)) throw new DesktopError("denied")
  for (const part of branch.split("/")) {
    if (part.startsWith(".") || part.endsWith(".lock")) throw new DesktopError("denied")
    validateName(part)
  }
  return true
}

type GitLocation = { admin: string; common: string }
export type Plumbing = { executable: string; args: string[]; options: ExecFileOptions }

export function plumbing(cwd: string, { admin, common }: GitLocation) {
  const { executable, args, options } = gitCommand(cwd)
  args.push(
    "--no-replace-objects",
    `--git-dir=${admin}`,
    `--work-tree=${cwd}`,
    "-c",
    "core.warnAmbiguousRefs=false",
  )
  return {
    executable,
    args,
    options: { ...options, env: { ...options.env, GIT_COMMON_DIR: common } },
  }
}

async function entriesFor(cwd: string, location: GitLocation, bytes: Buffer): Promise<Entries> {
  const { executable, args, options } = plumbing(cwd, location)
  const { stdout } = await run(executable, [...args, "ls-files", "--stage", "--sparse", "-z"], {
    ...options,
    encoding: "buffer",
  })
  return parseEntries(stdout, bytes)
}

export function parseEntries(stdout: Buffer, bytes: Buffer): Entries {
  const entries: Entries = []
  const spelling = new Map<string, string>()
  let start = 0
  while (start < stdout.length) {
    const end = stdout.indexOf(0, start)
    if (end < 0) throw new DesktopError("io")
    const match = /^(100644|100755|120000|160000) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t(.+)$/u.exec(
      utf8.decode(stdout.subarray(start, end)),
    )
    if (!match?.[4] || !match[1] || !match[2]) throw new DesktopError("unsupported")
    const [, mode, oid, stage, relativePath] = match
    if (relativePath.length > 32767 || /^0+$/.test(oid)) throw new DesktopError("unsupported")
    let path = ""
    for (const name of relativePath.split("/")) {
      try {
        validateName(name)
      } catch (error) {
        if (error instanceof DesktopError && error.code === "invalid")
          throw new DesktopError("unsupported")
        throw error
      }
      path += `/${name}`
      const key = path.toUpperCase()
      const previous = spelling.get(key)
      if (previous && previous !== name) throw new DesktopError("unsupported")
      spelling.set(key, name)
    }
    entries.push({ relativePath, mode, oid, stage: Number(stage) })
    start = end + 1
  }
  if (bytes.readUInt32BE(8) !== entries.length) throw new DesktopError("conflict")
  return entries
}

// 같은 위조 TREE가 양쪽에 있어도 통과할 수 없다. 정렬된 원본 항목으로 유효한
// 각 디렉터리의 Git tree 객체를 재구성한다. 무효 노드는 OID를 제공하지 않는다.
function verifyTree(index: RawIndex, format: "sha1" | "sha256") {
  const nodes = new Map<string, { oid: string; count: number; parts: Buffer[] }>()
  for (const { prefix, oid } of index.tree) {
    nodes.set(prefix, { oid, count: 0, parts: [] })
  }
  for (const entry of index.entries) {
    const path = entry.relativePath
    let parent = nodes.get("")
    let start = 0
    while (parent) {
      parent.count++
      const slash = path.indexOf("/", start)
      const child = slash < 0 ? undefined : nodes.get(path.slice(0, slash + 1))
      if (parent.oid) {
        if (entry.intent || (slash >= 0 && !child?.oid)) throw new DesktopError("unsupported")
        if (!child?.count) {
          const name = child ? path.slice(start, slash) : path.slice(start)
          const mode = child ? "40000" : entry.mode
          parent.parts.push(
            Buffer.from(`${mode} ${name}\0`),
            Buffer.from(child?.oid ?? entry.oid, "hex"),
          )
        }
      }
      parent = child
      start = slash + 1
    }
  }
  for (const { prefix, entries, oid } of index.tree) {
    if (entries < 0) continue
    const node = nodes.get(prefix)
    if (!node || node.count !== entries || (prefix && !entries))
      throw new DesktopError("unsupported")
    const size = node.parts.reduce((total, part) => total + part.length, 0)
    const hash = createHash(format).update(`tree ${size}\0`)
    for (const part of node.parts) hash.update(part)
    if (hash.digest("hex") !== oid) throw new DesktopError("unsupported")
  }
}

function verifyPaths(index: RawIndex) {
  const spelling = new Map<string, string>()
  function register(parent: string, name: string, directory: boolean) {
    validateName(name)
    if (/~\d+(?:\.|$)/.test(name)) throw new DesktopError("unsupported")
    const path = parent + name
    const key = path.toUpperCase()
    const exact = directory ? `${path}/` : path
    const seen = spelling.get(key)
    if (seen && seen !== exact) throw new DesktopError("unsupported")
    spelling.set(key, exact)
    if (spelling.size > 10_000) throw new DesktopError("unsupported")
    return exact
  }
  for (const { relativePath } of index.entries) {
    const parts = relativePath.split("/")
    if (parts.length > 257) throw new DesktopError("unsupported")
    let prefix = ""
    for (const [i, name] of parts.entries()) prefix = register(prefix, name, i < parts.length - 1)
  }
  for (const { prefix } of index.tree) {
    if (!prefix) continue
    const start = prefix.lastIndexOf("/", prefix.length - 2) + 1
    register(prefix.slice(0, start), prefix.slice(start, -1), true)
  }
}

export function verifyCandidate(
  original: Buffer | undefined,
  candidate: Buffer,
  format: "sha1" | "sha256",
  path: string,
  desired: { mode: string; oid: string } | null,
): void {
  const before = original && decodeRawIndex(original, format)
  const after = decodeRawIndex(candidate, format)
  const previous = before?.entries.find((entry) => entry.relativePath === path)
  const position = after.entries.findIndex((entry) => entry.relativePath === path)
  const target = after.entries[position]
  if (
    previous?.assume ||
    previous?.skip ||
    (previous?.intent && !desired) ||
    target?.assume ||
    target?.skip ||
    target?.intent
  )
    throw new DesktopError("unsupported")
  if (desired ? target?.mode !== desired.mode || target.oid !== desired.oid : !previous || target)
    throw new DesktopError("conflict")
  // --index-info는 대상의 mode 외 stat 필드를 0으로 초기화한다.
  const record = after.raw[position]
  if (record?.subarray(0, 40).some((byte, i) => (i < 24 || i >= 28) && byte !== 0))
    throw new DesktopError("conflict")

  let next = 0
  for (const [i, entry] of after.entries.entries()) {
    if (entry === target) continue
    if (previous && before?.entries[next] === previous) next++
    const prior = before?.raw[next++]
    if (!prior || !after.raw[i]?.equals(prior)) throw new DesktopError("conflict")
  }
  if (previous && before?.entries[next] === previous) next++
  if (next !== (before?.entries.length ?? 0)) throw new DesktopError("conflict")

  if ((before?.tree.length ?? 0) !== after.tree.length) throw new DesktopError("conflict")
  for (const [i, node] of after.tree.entries()) {
    const saved = before?.tree[i]
    if (
      !saved ||
      node.prefix !== saved.prefix ||
      node.children !== saved.children ||
      (path.startsWith(node.prefix)
        ? node.entries !== -1
        : node.entries !== saved.entries || node.oid !== saved.oid)
    )
      throw new DesktopError("conflict")
  }

  // 추가·교체 때는 후보, 제거 때는 원본 하나에 양쪽의 모든 경로가 있다.
  verifyPaths(!desired && before ? before : after)
  if (before?.tree.length) verifyTree(before, format)
}

async function saveBlobs(cwd: string, location: GitLocation, entries: Entries, objects: Objects) {
  const ids = new Map<string, string>()
  for (const entry of entries) if (entry.mode !== "160000") ids.set(entry.oid, "")
  if (!ids.size) return ids
  looseObjects(location.common, ids)
  await readBlobs(plumbing(cwd, location), ids.keys(), 0x7fffffff, async (oid, bytes) => {
    ids.set(oid, await objects.put(bytes))
  })
  for (const entry of entries) if (entry.mode !== "160000") entry.blob = ids.get(entry.oid)
  return ids
}

export async function readBlobs(
  { executable, args, options }: Plumbing,
  oids: Iterable<string>,
  maxBytes: number,
  put: (oid: string, bytes: Buffer) => void | Promise<void>,
) {
  const ids = Array.from(oids)
  const child = spawn(executable, [...args, "cat-file", "--batch"], {
    ...options,
    stdio: ["pipe", "pipe", "ignore"],
  })
  const { promise: closed, resolve: finish } = Promise.withResolvers<number | null>()
  child.once("error", () => finish(null))
  child.once("close", finish)
  child.stdin.on("error", () => child.kill())
  try {
    child.stdin.end(`${ids.join("\n")}\n`)
    // --batch: 헤더와 바이너리는 서로 다른 청크에 걸칠 수 있다. 객체 하나씩 검증·저장한다.
    const stream = child.stdout[Symbol.asyncIterator]()
    let chunk: Buffer = Buffer.alloc(0)
    async function more() {
      const next = await stream.next()
      if (next.done) throw new DesktopError("io")
      chunk = next.value
    }
    for (const oid of ids) {
      let header = ""
      while (true) {
        if (!chunk.length) await more()
        const lf = chunk.indexOf(10)
        const count = lf < 0 ? chunk.length : lf + 1
        if (header.length + count > 100) throw new DesktopError("io")
        header += chunk.toString("latin1", 0, count)
        chunk = chunk.subarray(count)
        if (lf >= 0) break
      }
      const match = /^([0-9a-f]+) blob (\d+)\n$/.exec(header)
      if (!match || match[1] !== oid) throw new DesktopError("io")
      const length = Number(match[2])
      if (length > maxBytes) throw new DesktopError("unsupported")
      const bytes = chunk.length >= length ? chunk.subarray(0, length) : Buffer.allocUnsafe(length)
      if (chunk.length >= length) chunk = chunk.subarray(length)
      else {
        let offset = 0
        while (offset < length) {
          if (!chunk.length) await more()
          const count = chunk.copy(bytes, offset)
          chunk = chunk.subarray(count)
          offset += count
        }
      }
      const hash = createHash(oid.length === 40 ? "sha1" : "sha256")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex")
      if (!chunk.length) await more()
      if (hash !== oid || chunk[0] !== 10) throw new DesktopError("io")
      chunk = chunk.subarray(1)
      await put(oid, bytes)
    }
    if (chunk.length || !(await stream.next()).done || (await closed) !== 0)
      throw new DesktopError("io")
  } finally {
    if (child.exitCode === null) child.kill()
    await closed
  }
}

export function indexVersion(ref: IndexRef) {
  if (!ref.git) return ref
  const { commonIdentity, adminIdentity, index } = ref
  return { git: true as const, commonIdentity, adminIdentity, index }
}

export function isIndexLink(ref: IndexRef, path: string) {
  if (!ref.git) return false
  const key = path.toUpperCase()
  return ref.entries.some(
    (entry) =>
      (entry.mode === "120000" || entry.mode === "160000") &&
      entry.relativePath.toUpperCase() === key,
  )
}

export async function inspectIndex(
  root: Root,
  repository: Root | undefined,
  objects: Objects,
  regularFile?: string,
) {
  const ref = await readIndex(root, repository, objects, false)
  if (regularFile && isIndexLink(ref, regularFile)) throw new DesktopError("unsupported")
  return indexVersion(ref)
}

export function captureIndex(root: Root, repository: Root | undefined, objects: Objects) {
  return readIndex(root, repository, objects, true)
}

async function readIndex(
  root: Root,
  repository: Root | undefined,
  objects: Objects,
  store: boolean,
): Promise<IndexRef> {
  try {
    verify(root)
    const neutral = objects.directory
    separate(root, neutral)
    if (!repository) {
      if (present(join(root.displayPath, ".git"))) throw new DesktopError("denied")
      return { git: false }
    }
    if (repository.displayPath !== root.displayPath) separate(repository, neutral)
    if (process.env.GIT_INDEX_FILE !== undefined) throw new DesktopError("unsupported")
    const before = location(root, repository)
    const { common, commonIdentity, admin, adminIdentity } = before
    const recheck = () => {
      verify(root)
      if (!isDeepStrictEqual(location(root, repository), before)) throw new DesktopError("conflict")
    }
    const format = await configFormat(common, neutral)
    recheck()
    const path = join(admin, "index")
    const trailer = format === "sha256" ? 32 : 20
    const symbolic = symbolicHead(admin, trailer * 2)
    if (!before.index) {
      if (!symbolic || !before.noRefs || present(join(common, "packed-refs")))
        throw new DesktopError("conflict")
      return { git: true, commonIdentity, adminIdentity, index: { exists: false }, entries: [] }
    }
    const stat = file(path)
    if (stamp(stat) !== before.index) throw new DesktopError("conflict")
    const bytes = read(path, stat)
    if (
      bytes.length < 12 + trailer ||
      !bytes.subarray(0, 4).equals(Buffer.from("DIRC")) ||
      !createHash(format)
        .update(bytes.subarray(0, -trailer))
        .digest()
        .equals(bytes.subarray(-trailer))
    )
      throw new DesktopError("io")
    const entries = await entriesFor(root.displayPath, before, bytes)
    const sha256 = store
      ? await objects.put(bytes)
      : createHash("sha256").update(bytes).digest("hex")
    recheck()
    if (store) {
      const ids = await saveBlobs(root.displayPath, before, entries, objects)
      recheck()
      looseObjects(common, ids)
    }
    if (!read(path, stat).equals(bytes)) throw new DesktopError("conflict")
    const index = {
      exists: true as const,
      identity: `${stat.dev}:${stat.ino}`,
      size: bytes.length,
      mode: Number(stat.mode),
      sha256,
    }
    return { git: true, commonIdentity, adminIdentity, index, entries }
  } catch (error) {
    if (error instanceof DesktopError) throw error
    throw new DesktopError("io")
  }
}
