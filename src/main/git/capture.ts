import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { localAuthor } from "../../shared/changes"
import { DesktopError } from "../ipc"
import type { Root } from "../paths"
import {
  directory,
  file,
  location,
  metadataTree,
  parseEntries,
  plumbing,
  present,
  read,
  readBlobs,
  stamp,
  verify,
} from "../protection/git-index"
import { separate, validateName } from "../protection/objects"
import { type Changes, classify } from "./changes"
import { gitCommand, run } from "./command"
import type { Version } from "./comparison"
import { decodeIndex, type IndexFlag } from "./flags"
import { commitTree, headRef, tip } from "./head"
import { parseChanges } from "./selection"

type Source = {
  readAuthor?: boolean
  workspace: Root
  repository: Root
  folder: string
  // 호출자가 작업 위치와 전용 임시 폴더의 신뢰·선택·출처를 매번 확인한다.
  check: () => void
}
type Format = "sha1" | "sha256"
type Entry = { oid: string; mode: string }
type Projection = {
  head: Version
  index: Version
  work: Version
  workStat: BigIntStats | undefined
  flags: IndexFlag | null
  changes: Changes
}
type Target = {
  oid: string
  path: string
  fanIdentity: string | null
  stat: BigIntStats | undefined
  packs: string | null
}
export type CapturedIndex = {
  format: Format
  rootIdentity: string
  location: { common: string; commonIdentity: string; adminIdentity: string; database: string }
  original: { stat: BigIntStats; bytes: Buffer } | undefined
  entries: ReadonlyMap<string, Projection>
  target: Target | undefined
}
const mib = 1024 * 1024
const empty = Buffer.alloc(0)

function blocked(flags: IndexFlag | null): Projection {
  return {
    head: null,
    index: null,
    work: null,
    workStat: undefined,
    flags,
    changes: { blocked: "unsupported" },
  }
}

function supported(ok: unknown): asserts ok {
  if (!ok) throw new DesktopError("unsupported")
}
function unchanged(ok: unknown): asserts ok {
  if (!ok) throw new DesktopError("conflict")
}

function records(output: Buffer) {
  supported(!output.length || (output.at(-1) === 0 && isUtf8(output)))
  const lines: string[] = []
  for (let start = 0; start < output.length; ) {
    const end = output.indexOf(0, start)
    supported(end > start && lines.length < 10_000)
    lines.push(output.toString("utf8", start, end))
    start = end + 1
  }
  return lines
}

function localConfig(output: Buffer, readAuthor = false) {
  let format: Format = "sha1"
  let name: string | undefined
  let email: string | undefined
  const seen = new Set<string>()
  for (const pair of records(output)) {
    const key = pair.slice(0, pair.indexOf("\n"))
    supported(!seen.has(key))
    seen.add(key)
    if (readAuthor && key === "user.name") name = pair.slice(key.length + 1)
    if (readAuthor && key === "user.email") email = pair.slice(key.length + 1)
    if (pair === "extensions.objectformat\nsha256") format = "sha256"
    else if (
      /^(?:remote\..+\.(?:url|fetch)|branch\..+\.(?:remote|merge)|user\.(?:name|email))\n.+$/.test(
        pair,
      )
    )
      continue
    else
      supported(
        /^(?:core\.repositoryformatversion\n[01]|core\.(?:filemode|bare|autocrlf)\nfalse|core\.(?:ignorecase|logallrefupdates|symlinks)\n(?:true|false)|extensions\.objectformat\nsha1)$/.test(
          pair,
        ),
      )
  }
  supported(seen.has("core.repositoryformatversion"))
  const author = name && email ? localAuthor.safeParse({ name, email }).data : undefined
  return { format, author: author ?? null }
}

// ls-tree -t도 포함해 모든 하위 트리의 원래 객체 바이트와 OID를 대조한다.
function treeEntries(output: Buffer, root: string, format: Format) {
  const trees = new Map([["", { oid: root, parts: [] as Buffer[] }]])
  const entries = new Map<string, Entry>()
  for (const line of records(output)) {
    const match =
      /^(040000 tree|100644 blob|100755 blob|120000 blob|160000 commit) ([0-9a-f]+)\t(.+)$/u.exec(
        line,
      )
    supported(match?.[1] && match[2]?.length === root.length && match[3])
    const [, kind, oid, path] = match
    const slash = path.lastIndexOf("/")
    const parent = trees.get(path.slice(0, slash + 1))
    supported(parent && !entries.has(path) && !trees.has(`${path}/`))
    const mode = kind.slice(0, 6)
    const name = path.slice(slash + 1)
    validateName(name)
    parent.parts.push(Buffer.from(`${Number(mode)} ${name}\0`), Buffer.from(oid, "hex"))
    if (mode === "040000") trees.set(`${path}/`, { oid, parts: [] })
    else entries.set(path, { mode, oid })
    supported(trees.size + entries.size <= 10_000)
  }
  for (const { oid, parts } of trees.values()) {
    const size = parts.reduce((n, bytes) => n + bytes.length, 0)
    const hash = createHash(format).update(`tree ${size}\0`)
    for (const part of parts) hash.update(part)
    unchanged(hash.digest("hex") === oid)
  }
  return entries
}

function workTree(root: string, observe: (path: string, max: number) => unknown) {
  const volume = present(root)?.dev
  const nodes = new Map<string, BigIntStats | undefined>()
  const folders = new Map<string, string>()
  const spelling = new Map<string, string>()
  function enter(path: string) {
    if (folders.has(path)) return
    const full = join(root, path)
    const id = directory(full)
    supported(present(full)?.dev === volume && folders.size < 10_000)
    if (path && present(join(full, ".git"))) throw new DesktopError("denied")
    folders.set(path, id)
    for (const name of [".gitignore", ".gitattributes"]) observe(join(full, name), mib)
  }
  enter("")
  function track(path: string, module = false) {
    const parts = path.split("/")
    let current = ""
    for (const name of parts) {
      validateName(name)
      supported(!/~\d+(?:\.|$)/.test(name))
      current = current ? `${current}/${name}` : name
      const key = current.toUpperCase()
      supported(!spelling.has(key) || spelling.get(key) === current)
      spelling.set(key, current)
      const full = join(root, current)
      if (!nodes.has(current)) {
        supported(nodes.size < 10_000)
        const stat = present(full)
        if (stat) {
          supported(stat.dev === volume)
          if (stat.isDirectory()) directory(full)
          else {
            if (stat.isFile()) supported(realpathSync.native(full) === full)
            file(full, stat)
          }
        }
        nodes.set(current, stat)
      }
      const stat = nodes.get(current)
      if (stat) {
        if (current !== path) enter(current)
        else supported(stat.isFile() || (module && stat.isDirectory()))
      }
    }
  }
  function recheck() {
    for (const [path, id] of folders) {
      const full = join(root, path)
      unchanged(directory(full) === id && (!path || !present(join(full, ".git"))))
    }
  }
  // Git의 탐색 전에 한 단계씩 상위 폴더와 제어 파일을 검증한다.
  async function others(
    git: (args: string[], input?: string) => Promise<Buffer>,
    index: Map<string, IndexFlag>,
  ) {
    let parents = [""]
    while (parents.length) {
      const candidates: string[] = []
      for (const parent of parents) {
        for (const child of readdirSync(join(root, parent), { withFileTypes: true })) {
          if (child.isFile() || (!parent && child.name === ".git")) continue
          validateName(child.name)
          const path = parent ? `${parent}/${child.name}` : child.name
          if (index.get(path)?.mode !== "160000") candidates.push(path)
        }
      }
      if (!candidates.length) break
      // check-ignore는 literal pathspec magic을 거부한다. 검증된 이름만 NUL로 보낸다.
      const ignored = new Set(
        records(
          await git(
            ["--no-literal-pathspecs", "check-ignore", "--no-index", "-z", "--stdin"],
            `${candidates.join("\0")}\0`,
          ),
        ),
      )
      parents = []
      for (const path of candidates) {
        if (ignored.has(path)) continue
        enter(path)
        parents.push(path)
      }
    }
    return records(await git(["ls-files", "--others", "--exclude-standard", "-z", "--"]))
  }
  return { nodes, track, recheck, others }
}

function previewable(bytes: Buffer) {
  try {
    parseChanges(bytes, bytes, empty)
    return true
  } catch (error) {
    if (error instanceof DesktopError && error.code === "unsupported") return false
    throw error
  }
}

function targetState(common: string, oid: string): Target {
  const objects = join(common, "objects")
  const fan = join(objects, oid.slice(0, 2))
  const fanIdentity = present(fan) ? directory(fan) : null
  const path = join(fan, oid.slice(2))
  const stat = fanIdentity ? present(path) : undefined
  if (stat) file(path, stat)
  const pack = join(objects, "pack")
  let packs = null
  if (!stat && present(pack)) {
    const digest = createHash("sha256").update(directory(pack))
    for (const name of readdirSync(pack))
      digest.update(JSON.stringify([name, stamp(file(join(pack, name)))]))
    packs = digest.digest("hex")
  }
  return { oid, path, fanIdentity, stat, packs }
}

function blobSizes(ids: Set<string>, output: Buffer, target?: Target, length?: number) {
  const lines = output.toString("latin1").split("\n")
  unchanged(lines.pop() === "")
  if (target && !ids.has(target.oid)) {
    const response = lines.pop()
    if (!target.stat) supported(response === `${target.oid} missing`)
    else unchanged(response === `${target.oid} blob ${length}`)
  }
  unchanged(lines.length === ids.size)
  const sizes = new Map<string, number>()
  for (const id of ids) {
    const match = /^([a-f0-9]+) blob (0|[1-9]\d*)$/.exec(lines[sizes.size] ?? "")
    unchanged(match?.[1] === id && Number.isSafeInteger(Number(match[2])))
    sizes.set(id, Number(match[2]))
  }
  if (target && ids.has(target.oid)) unchanged(sizes.get(target.oid) === length)
  return sizes
}

async function snapshot(
  { workspace, repository, check, readAuthor }: Source,
  home: string,
  identity: string,
  desired?: Version,
) {
  const root = workspace.displayPath
  const before = location(workspace, repository, { left: 10_000 })
  const { admin, common } = before
  metadataTree(join(common, "objects"), { left: 20_000 })
  const metadata = new Map<
    string,
    { stamp: string; bytes: Buffer; stat: BigIntStats } | undefined
  >()
  let metadataLeft = 32 * mib
  function observe(path: string, max: number) {
    const stat = present(path)
    if (!stat) {
      metadata.set(path, undefined)
      return undefined
    }
    supported(stat.size <= max && stat.size <= metadataLeft)
    metadataLeft -= Number(stat.size)
    const bytes = read(path, file(path, stat))
    metadata.set(path, { stamp: stamp(stat), bytes, stat })
    return bytes
  }
  if (admin !== common) {
    unchanged(observe(join(root, ".git"), 128 * 1024))
    for (const name of ["gitdir", "commondir"]) unchanged(observe(join(admin, name), 128 * 1024))
  }
  const head = observe(join(admin, "HEAD"), 4096)
  unchanged(head && observe(join(common, "config"), mib))
  const target = headRef(head, head.length === 65 ? "sha256" : "sha1")
  const ref = "ref" in target ? target.ref : undefined
  if (ref) for (const part of ref.split("/")) validateName(part)
  const loose = ref ? observe(join(common, ref), 65) : undefined
  const packed = observe(join(common, "packed-refs"), 4 * mib)
  for (const name of ["attributes", "exclude"]) observe(join(common, "info", name), mib)
  const actual = join(admin, "index")
  const bytes = observe(actual, 16 * mib)
  // 비동기 설정 확인 전에 인덱스 경로를 고정하고 이후 저장소 형식과 대조한다.
  if (bytes) supported(bytes.length >= 12 && bytes.readUInt32BE(8) <= 10_000)
  const indexFormat =
    bytes && createHash("sha1").update(bytes.subarray(0, -20)).digest().equals(bytes.subarray(-20))
      ? "sha1"
      : "sha256"
  const flags = bytes ? decodeIndex(bytes, indexFormat, "capture") : []
  unchanged(!flags.some((entry) => entry.stage))
  const workTreeState = workTree(root, observe)
  const { nodes } = workTreeState
  for (const entry of flags) workTreeState.track(entry.relativePath, entry.mode === "160000")
  const copy = join(home, "index")
  let owned: BigIntStats | undefined
  function origins() {
    check()
    verify(workspace)
    unchanged(!present(join(common, "packed-refs.lock")) && !present(join(common, "config.lock")))
    unchanged(isDeepStrictEqual(before, location(workspace, repository, { left: 10_000 })))
    workTreeState.recheck()
    for (const [path, seen] of metadata) {
      const stat = present(path)
      unchanged(stat ? seen?.stamp === stamp(file(path, stat)) : !seen)
    }
  }
  function recheck() {
    origins()
    unchanged(directory(home) === identity && readdirSync(home).length === (owned ? 1 : 0))
    if (owned) unchanged(stamp(file(copy)) === stamp(owned))
    else unchanged(!present(copy))
  }
  async function guarded<T>(task: () => Promise<T>) {
    recheck()
    try {
      return await task()
    } finally {
      recheck()
    }
  }
  const neutral = gitCommand(home)
  const env = { ...neutral.options.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home }
  const config = await guarded(() =>
    run({ ...neutral, options: { ...neutral.options, env } }, [
      "config",
      "--no-includes",
      `--file=${join(common, "config")}`,
      "--null",
      "--list",
    ]),
  )
  const { format, author } = localConfig(config, readAuthor)
  const oid = "oid" in target ? target.oid : tip(target.ref, loose, packed, format)
  supported(!oid || oid.length === (format === "sha1" ? 40 : 64))
  unchanged(bytes || (!oid && before.noRefs && !packed))
  supported(!bytes || indexFormat === format)
  const cmd = plumbing(root, before)
  cmd.args.push("--literal-pathspecs")
  const childEnv = { ...cmd.options.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home }
  const command = { ...cmd, options: { ...cmd.options, env: childEnv } }
  const resolved = await guarded(() =>
    run(command, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
  )
  unchanged(resolved.equals(Buffer.from(`${actual.replaceAll("\\", "/")}\n`)))
  try {
    if (bytes) {
      const fd = openSync(copy, "wx", 0o600)
      try {
        writeFileSync(fd, bytes)
      } finally {
        owned = fstatSync(fd, { bigint: true })
        closeSync(fd)
      }
      unchanged(read(copy, file(copy)).equals(bytes))
    }
    const isolated = {
      ...command,
      options: { ...command.options, env: { ...childEnv, GIT_INDEX_FILE: copy } },
    }
    const git = (args: string[], input?: string) => guarded(() => run(isolated, args, input))
    const stage = await git(["ls-files", "--stage", "--sparse", "-z", "--"])
    if (bytes) {
      const parsed = parseEntries(stage, bytes)
      for (const [i, entry] of flags.entries()) {
        const listed = parsed[i]
        unchanged(
          listed &&
            entry.oid === listed.oid &&
            entry.mode === listed.mode &&
            entry.stage === listed.stage &&
            entry.relativePath === listed.relativePath,
        )
      }
    } else unchanged(!stage.length)
    let heads = new Map<string, Entry>()
    if (oid) {
      const tree = commitTree(await git(["cat-file", "commit", oid]), oid)
      heads = treeEntries(
        await git(["ls-tree", "--full-tree", "-r", "-t", "-z", tree, "--"]),
        tree,
        format,
      )
    }
    const index = new Map(flags.map((entry) => [entry.relativePath, entry]))
    const paths = new Set([...heads.keys(), ...index.keys()])
    for (const [path, h] of heads)
      workTreeState.track(path, h.mode === "160000" || index.get(path)?.mode === "160000")
    const others = await workTreeState.others(git, index)
    const untracked = new Set(others)
    unchanged(untracked.size === others.length)
    for (const path of others) {
      workTreeState.track(path)
      unchanged(!index.has(path) && nodes.get(path))
      paths.add(path)
    }
    const excluded = new Set<string>()
    for (const path of paths) {
      const h = heads.get(path)
      const i = index.get(path)
      if (
        h?.mode === "160000" ||
        i?.mode === "160000" ||
        h?.mode === "120000" ||
        i?.mode === "120000" ||
        i?.skip ||
        i?.assume
      )
        excluded.add(path)
      let slash = path.indexOf("/")
      while (slash !== -1) {
        supported(!paths.has(path.slice(0, slash)))
        slash = path.indexOf("/", slash + 1)
      }
    }
    if (paths.size) {
      const names = `${Array.from(paths).join("\0")}\0`
      for (const extra of [[], ["--cached"]]) {
        // --all은 명시적인 filter=unspecified도 빠뜨리지 않는다.
        const attributes = await git(["check-attr", ...extra, "-z", "--stdin", "--all"], names)
        if (!attributes.length) continue
        supported(isUtf8(attributes))
        const fields = attributes.toString().split("\0")
        supported(fields.pop() === "" && fields.length % 3 === 0)
        for (let n = 0; n < fields.length; n += 3) {
          const path = fields[n]
          supported(path && paths.has(path) && fields[n + 1])
          excluded.add(path)
        }
      }
    }
    const ids = new Set<string>()
    const blobs = new Map<string, Buffer>()
    const entries = new Map<string, Projection>()
    let remaining = 32 * mib
    for (const path of paths) {
      const h = heads.get(path) ?? null
      const i = index.get(path) ?? null
      const stat = nodes.get(path)
      if (excluded.has(path) || (stat && stat.size > mib)) {
        entries.set(path, blocked(i))
        continue
      }
      let work: Version = null
      let workId: { oid: string } | null = null
      if (stat) {
        const full = join(root, path)
        unchanged(stamp(file(full)) === stamp(stat))
        const bytes = read(full, stat)
        const oid = createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
        if ((i?.oid !== oid && bytes.includes(13)) || !previewable(bytes)) {
          entries.set(path, blocked(i))
          continue
        }
        remaining -= bytes.length
        supported(remaining >= 0)
        workId = { oid }
        work = { mode: i?.mode === "100755" ? "100755" : "100644", bytes }
      }
      const changes = classify(h, i, workId)
      if (changes.blocked) {
        entries.set(path, blocked(i))
        continue
      }
      // 인덱스에서 제거한 파일이 디스크에 남아도 제외 규칙에 걸리면 미추적 목록에는 없다.
      if (changes.untracked && !untracked.has(path)) delete changes.untracked
      entries.set(path, { head: null, index: null, work, workStat: stat, flags: i, changes })
      if (work && workId && ((!i?.intent && i?.oid === workId.oid) || h?.oid === workId.oid))
        blobs.set(workId.oid, work.bytes)
      if (h) ids.add(h.oid)
      if (i && !i.intent) ids.add(i.oid)
    }
    const target = desired
      ? targetState(
          common,
          createHash(format)
            .update(`blob ${desired.bytes.length}\0`)
            .update(desired.bytes)
            .digest("hex"),
        )
      : undefined
    // 별도 Git 실행 없이 기존 조회의 마지막 줄에만 선택한 원문의 주소를 넣는다.
    if (target && !target.stat) supported(ids.size && !ids.has(target.oid))
    if (ids.size) {
      const names = Array.from(ids)
      if (target && !ids.has(target.oid)) names.push(target.oid)
      const sizes = blobSizes(
        ids,
        await git(["cat-file", "--batch-check"], `${names.join("\n")}\n`),
        target,
        desired?.bytes.length,
      )
      ids.clear()
      for (const [id, bytes] of blobs) unchanged(sizes.get(id) === bytes.length)
      for (const [path, entry] of entries) {
        if (entry.changes.blocked) continue
        const h = heads.get(path)
        const i = entry.flags?.intent ? null : entry.flags
        if (
          (h && (sizes.get(h.oid) ?? Infinity) > mib) ||
          (i && (sizes.get(i.oid) ?? Infinity) > mib)
        ) {
          entries.set(path, blocked(entry.flags))
          continue
        }
        if (h && !blobs.has(h.oid)) ids.add(h.oid)
        if (i && !blobs.has(i.oid)) ids.add(i.oid)
      }
      if (ids.size)
        await guarded(() =>
          readBlobs(isolated, ids, mib, (id, bytes) => {
            unchanged(sizes.get(id) === bytes.length)
            if (!previewable(bytes)) return
            remaining -= bytes.length
            supported(remaining >= 0)
            blobs.set(id, bytes)
          }),
        )
      function version(entry: Entry | null | undefined): Version {
        if (!entry) return null
        const bytes = blobs.get(entry.oid)
        supported(entry.mode === "100644" || entry.mode === "100755")
        return bytes ? { mode: entry.mode, bytes } : null
      }
      for (const [path, entry] of entries) {
        if (entry.changes.blocked) continue
        const h = heads.get(path)
        const i = entry.flags?.intent ? null : entry.flags
        entry.head = version(h)
        entry.index = version(i)
        if ((h && !entry.head) || (i && !entry.index)) entries.set(path, blocked(entry.flags))
      }
    }
    unchanged(isDeepStrictEqual(await workTreeState.others(git, index), others))
    // Git 비교가 반환되는 동안 원본이나 작업 위치가 바뀌면 결과를 폐기한다.
    function originals() {
      origins()
      metadataTree(join(common, "objects"), { left: 20_000 })
      if (target) {
        const actual = targetState(common, target.oid)
        unchanged(actual.fanIdentity === target.fanIdentity && actual.packs === target.packs)
        unchanged(
          target.stat ? actual.stat && stamp(target.stat) === stamp(actual.stat) : !actual.stat,
        )
      }
      for (const [path, seen] of metadata)
        if (seen) unchanged(read(path, file(path)).equals(seen.bytes))
      for (const [path, previous] of nodes) {
        const full = join(root, path)
        const stat = present(full)
        if (!previous) unchanged(!stat)
        else if (previous.isDirectory())
          unchanged(stat && directory(full) === `${previous.dev}:${previous.ino}`)
        else {
          unchanged(stat && stamp(previous) === stamp(file(full, stat)))
          const work = entries.get(path)?.work
          if (work) unchanged(read(full, stat).equals(work.bytes))
        }
      }
    }
    recheck()
    const proof = createHash("sha256").update(
      JSON.stringify([workspace, repository, before, format, ref, oid]),
    )
    for (const [path, seen] of metadata) {
      proof.update(JSON.stringify([path, seen?.stamp]))
      if (seen) proof.update(seen.bytes)
    }
    for (const [path, stat] of nodes) {
      proof.update(JSON.stringify([path, stat && stamp(stat)]))
      const work = entries.get(path)?.work
      if (work) proof.update(work.bytes)
    }
    originals()
    return {
      ref,
      oid,
      author,
      entries,
      proof: proof.digest("hex"),
      originals,
      format,
      location: before,
      rootIdentity: workspace.identity,
      original: metadata.get(actual),
      target,
    }
  } finally {
    if (owned) {
      unchanged(directory(home) === identity && stamp(file(copy)) === stamp(owned))
      unlinkSync(copy)
    }
  }
}

export async function capture(source: Source, desired?: Version) {
  const { workspace, repository, folder, check } = source
  try {
    check()
    supported(process.platform === "win32" && process.env.GIT_INDEX_FILE === undefined)
    for (const root of [workspace, repository]) {
      supported(/^[A-Z]:\\/i.test(root.displayPath))
      verify(root)
      separate(root, join(folder, "capture"))
    }
    supported(/^[A-Z]:\\/i.test(folder))
    const parent = directory(folder)
    const home = mkdtempSync(join(folder, "capture-"))
    const identity = directory(home)
    try {
      return await snapshot(source, home, identity, desired)
    } finally {
      unchanged(
        directory(folder) === parent && directory(home) === identity && !readdirSync(home).length,
      )
      rmdirSync(home)
    }
  } catch (error) {
    if (error instanceof DesktopError) throw error
    throw new DesktopError("io")
  }
}
