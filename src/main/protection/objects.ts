import { isUtf8 } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import { type BigIntStats, lstatSync, mkdirSync, realpathSync } from "node:fs"
import { type FileHandle, open, readdir } from "node:fs/promises"
import { dirname, join, parse, sep } from "node:path"
import { DesktopError } from "../ipc"
import { inspectRoot, type Root } from "../paths"
import type { Helper } from "./mutation"
import { ObjectPublisher } from "./object-publisher"
import type { FileRef, Tree } from "./types"

function failure(error: unknown): never {
  if (error instanceof DesktopError) throw error
  if (error instanceof Error && "code" in error) {
    if (error.code === "EEXIST" || error.code === "EBUSY") throw new DesktopError("conflict")
    if (error.code === "EACCES" || error.code === "EPERM") throw new DesktopError("denied")
  }
  throw new DesktopError("io")
}

function check(ok: boolean) {
  if (!ok) throw new DesktopError("conflict")
}

function identity(stat: BigIntStats) {
  if (!stat.ino) throw new DesktopError("unsupported")
  return `${stat.dev}:${stat.ino}`
}

const reserved = /^\.omp-desktop-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(stage|held)$/i
const device = /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

export function validateName(name: string) {
  if (
    name.includes("/") ||
    !name ||
    name.length > 255 ||
    !name.isWellFormed() ||
    /[\p{Cc}<>:"\\|?*]|[. ]$/u.test(name) ||
    device.test(name)
  )
    throw new DesktopError("invalid")
  if (name.toLowerCase() === ".git" || reserved.test(name)) throw new DesktopError("denied")
}

function directoryChain(path: string, expected?: Root) {
  if (process.platform === "win32" ? !/^[A-Z]:\\/i.test(path) : !path.startsWith("/"))
    throw new DesktopError("invalid")
  let parent = parse(path).root
  const ids: string[] = []
  for (const name of path.slice(parent.length).split(sep)) {
    validateName(name)
    parent = join(parent, name)
    const stat = lstatSync(parent, { bigint: true })
    if (!stat.isDirectory()) throw new DesktopError("denied")
    ids.push(identity(stat))
  }
  const root = inspectRoot(path)
  check(root.displayPath === path && root.identity === ids.at(-1))
  if (expected && (expected.rootKey !== root.rootKey || expected.identity !== root.identity))
    throw new DesktopError("stale")
  return ids
}

function locate(root: Root, relativePath: string) {
  const names = relativePath.split("/")
  for (const name of names) validateName(name)
  const ids = directoryChain(root.displayPath, root)
  let parent = root.displayPath
  let stat = lstatSync(parent, { bigint: true })
  const volume = stat.dev
  for (const name of names.slice(0, -1)) {
    parent = join(parent, name)
    stat = lstatSync(parent, { bigint: true })
    if (
      !stat.isDirectory() ||
      stat.dev !== volume ||
      realpathSync.native(parent) !== parent ||
      lstatSync(join(parent, ".git"), { throwIfNoEntry: false })
    )
      throw new DesktopError("denied")
    ids.push(identity(stat))
  }
  const path = join(parent, names.at(-1) ?? "")
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (file) {
    if (file.dev !== volume) throw new DesktopError("denied")
    unchanged(file, regular(path))
  }
  return { path, parentIdentity: identity(stat), ids, file }
}

export async function safeFile(
  root: Root,
  relativePath: string,
): Promise<{ path: string; parentIdentity: string }> {
  try {
    const { path, parentIdentity } = locate(root, relativePath)
    return { path, parentIdentity }
  } catch (error) {
    failure(error)
  }
}

function regular(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(path) !== path)
    throw new DesktopError("denied")
  return stat
}

function unchanged(a: BigIntStats, b: BigIntStats) {
  check(
    identity(a) === identity(b) &&
      a.size === b.size &&
      a.mode === b.mode &&
      a.nlink === b.nlink &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs &&
      a.birthtimeNs === b.birthtimeNs,
  )
}

async function read(handle: FileHandle, expected: BigIntStats, output?: Buffer | FileHandle) {
  unchanged(expected, await handle.stat({ bigint: true }))
  const hash = createHash("sha256")
  const size = Number(expected.size)
  if (!Number.isSafeInteger(size)) throw new DesktopError("unsupported")
  const bytes = Buffer.isBuffer(output) ? output : Buffer.allocUnsafe(Math.min(256 * 1024, size))
  let offset = 0
  while (offset < size) {
    const start = output === bytes ? offset : 0
    const { bytesRead } = await handle.read(
      bytes,
      start,
      Math.min(size - offset, bytes.length),
      offset,
    )
    check(bytesRead > 0)
    const chunk = bytes.subarray(start, start + bytesRead)
    hash.update(chunk)
    if (output && !Buffer.isBuffer(output)) await output.writeFile(chunk)
    offset += bytesRead
  }
  unchanged(expected, await handle.stat({ bigint: true }))
  return hash.digest("hex")
}

export async function inspectFile(root: Root, relativePath: string, limit: number) {
  try {
    const { path, ids, file, parentIdentity } = locate(root, relativePath)
    if (!file) return { parentIdentity, before: { exists: false } as const, bytes: null }
    if (file.size > limit) throw new DesktopError("unsupported")
    const handle = await open(path, "r")
    try {
      const bytes = Buffer.allocUnsafe(Number(file.size))
      const sha256 = await read(handle, file, bytes)
      const final = locate(root, relativePath)
      if (!final.file || !ids.every((id, i) => id === final.ids[i]))
        throw new DesktopError("conflict")
      unchanged(file, final.file)
      return {
        parentIdentity,
        bytes,
        before: {
          exists: true,
          identity: identity(file),
          mode: Number(file.mode),
          sha256,
          size: bytes.length,
        } as const,
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    failure(error)
  }
}

export function separate(root: Root, directory: string) {
  const data = join(dirname(directory), sep).toLowerCase()
  const work = join(root.displayPath, sep).toLowerCase()
  if (work.startsWith(data) || data.startsWith(work)) throw new DesktopError("denied")
}

export class Objects {
  private readonly location: string
  private readonly custody: string[]
  private readonly staging: string
  private readonly stageIdentity: string
  private readonly command: string
  private readonly publisher: ObjectPublisher

  constructor(userData: string, helper: Helper) {
    try {
      this.custody = directoryChain(userData)
      this.location = join(userData, "checkpoint-objects")
      if (!lstatSync(this.location, { throwIfNoEntry: false }))
        mkdirSync(this.location, { mode: 0o700 })
      this.staging = join(userData, "checkpoint-staging")
      if (!lstatSync(this.staging, { throwIfNoEntry: false }))
        mkdirSync(this.staging, { mode: 0o700 })
      this.stageIdentity = identity(lstatSync(this.staging, { bigint: true }))
      const objectsId = identity(lstatSync(this.location, { bigint: true }))
      this.command = [
        "P1",
        Buffer.from(userData).toString("base64"),
        this.custody.join(","),
        this.stageIdentity,
        objectsId,
      ].join(" ")
      this.custody.push(objectsId)
      this.publisher = new ObjectPublisher(helper, objectsId)
      this.guard()
    } catch (error) {
      failure(error)
    }
  }

  get directory(): string {
    try {
      this.guard()
      return this.location
    } catch (error) {
      return failure(error)
    }
  }

  private guard() {
    const ids = directoryChain(this.location)
    check(ids.length === this.custody.length && ids.every((id, i) => id === this.custody[i]))
    const stage = lstatSync(this.staging, { bigint: true })
    check(
      stage.isDirectory() &&
        identity(stage) === this.stageIdentity &&
        realpathSync.native(this.staging) === this.staging,
    )
  }

  private async verify(hash: string, load: boolean, published?: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new DesktopError("invalid")
    const path = join(this.directory, hash)
    const stat = regular(path)
    if (published) check(identity(stat) === published)
    if (load && stat.size > 0x7fffffffn) throw new DesktopError("unsupported")
    const data = load ? Buffer.allocUnsafe(Number(stat.size)) : undefined
    const file = await open(path, "r")
    try {
      check((await read(file, stat, data)) === hash)
      this.guard()
      unchanged(stat, regular(path))
      return data
    } finally {
      await file.close()
    }
  }

  async get(hash: string): Promise<Buffer> {
    try {
      const data = await this.verify(hash, true)
      if (!data) throw new DesktopError("io")
      return data
    } catch (error) {
      failure(error)
    }
  }

  async put(bytes: Uint8Array): Promise<string> {
    try {
      const hash = createHash("sha256").update(bytes).digest("hex")
      await this.store(hash, BigInt(bytes.length), (file) => file.writeFile(bytes))
      return hash
    } catch (error) {
      failure(error)
    }
  }

  async capture(root: Root, relativePath: string): Promise<FileRef> {
    try {
      separate(root, this.directory)
      const { path, ids, file } = locate(root, relativePath)
      if (!file) return { exists: false }
      const source = await open(path, "r")
      try {
        const sha256 = await read(source, file)
        await this.store(sha256, file.size, async (target) => {
          check((await read(source, file, target)) === sha256)
        })
        unchanged(file, await source.stat({ bigint: true }))
        const final = locate(root, relativePath)
        if (!final.file || !ids.every((id, i) => id === final.ids[i]))
          throw new DesktopError("conflict")
        unchanged(file, final.file)
        return {
          exists: true,
          identity: identity(file),
          sha256,
          mode: Number(file.mode),
          size: Number(file.size),
        }
      } finally {
        await source.close()
      }
    } catch (error) {
      failure(error)
    }
  }

  private async store(hash: string, size: bigint, copy: (file: FileHandle) => Promise<void>) {
    const directory = this.directory
    const dest = join(directory, hash)
    let published: string | undefined
    if (!lstatSync(dest, { throwIfNoEntry: false })) {
      const ticket = randomUUID()
      const temp = join(this.staging, `${hash}.${ticket}.tmp`)
      let createdId: string
      const file = await open(temp, "wx+", 0o600)
      try {
        const created = await file.stat({ bigint: true })
        createdId = identity(created)
        this.guard()
        unchanged(created, regular(temp))
        await copy(file)
        await file.sync()
        const written = await file.stat({ bigint: true })
        check(written.size === size && (await read(file, written)) === hash)
        this.guard()
        unchanged(written, regular(temp))
      } finally {
        await file.close()
      }
      // Interrupted copies stay isolated. Only the helper can publish, without a two-link interval.
      const line = [this.command, ticket, hash, size, createdId].join(" ")
      published = await this.publisher.publish(line, () => this.guard())
    }
    await this.verify(hash, false, published)
  }
}

function exclusion(
  path: string,
  name: string,
  stat: BigIntStats,
  volume: bigint,
): Tree["excluded"][number]["reason"] | undefined {
  if (name.toLowerCase() === ".git") return "git"
  if (reserved.test(name)) return "reserved"
  if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1n)) return "link"
  if (stat.dev !== volume) return "volume"
  if (!stat.isDirectory() && !stat.isFile()) return "special"
  if (realpathSync.native(path) !== path) throw new DesktopError("denied")
  if (stat.isDirectory() && lstatSync(join(path, ".git"), { throwIfNoEntry: false }))
    return "repository"
}

export async function scan(
  root: Root,
  objects: Objects,
  gitlinks: readonly string[] = [],
): Promise<Tree> {
  const tree: Tree = { files: [], directories: [], excluded: [] }
  const links = new Set(gitlinks)
  const children = new Map<string, Map<string, string>>()
  for (const link of links) {
    let prefix = ""
    for (const name of link.split("/")) {
      validateName(name)
      const expected = children.get(prefix) ?? new Map<string, string>()
      const key = name.toLowerCase()
      if (expected.has(key) && expected.get(key) !== name) throw new DesktopError("conflict")
      expected.set(key, name)
      children.set(prefix, expected)
      prefix += `${name}/`
    }
  }

  function absent(relativePath: string, parentIdentity: string | null) {
    if (links.has(relativePath))
      tree.excluded.push({ relativePath, parentIdentity, identity: null, reason: "repository" })
    const nested = children.get(`${relativePath}/`)
    if (nested) for (const name of nested.values()) absent(`${relativePath}/${name}`, null)
  }

  async function visit(parent: string, prefix: string, before: BigIntStats) {
    const parentIdentity = identity(before)
    const names = (await readdir(parent, { encoding: "buffer" }))
      .map((name) => {
        if (!isUtf8(name)) throw new DesktopError("unsupported")
        return name.toString()
      })
      .sort()
    unchanged(before, lstatSync(parent, { bigint: true }))
    const seen = new Map<string, string>()
    for (const name of names) {
      const key = name.toLowerCase()
      if (seen.has(key)) throw new DesktopError("unsupported")
      seen.set(key, name)
      if (key !== ".git" && !reserved.test(name)) validateName(name)
    }
    const expected = children.get(prefix)
    if (expected) {
      for (const [key, name] of expected) {
        if (seen.has(key)) check(seen.get(key) === name)
        // A short name can resolve on NTFS despite being absent from the listing.
        else check(!lstatSync(join(parent, name), { throwIfNoEntry: false }))
      }
    }
    for (const name of names) {
      unchanged(before, lstatSync(parent, { bigint: true }))
      const path = join(parent, name)
      const relativePath = prefix + name
      const stat = lstatSync(path, { bigint: true })
      const id = identity(stat)
      const reason = links.has(relativePath)
        ? "repository"
        : exclusion(path, name, stat, before.dev)
      if (reason) {
        tree.excluded.push({ relativePath, parentIdentity, identity: id, reason })
      } else if (stat.isDirectory()) {
        tree.directories.push({ relativePath, identity: id })
        await visit(path, `${relativePath}/`, stat)
      } else {
        check(!children.has(`${relativePath}/`))
        const file = await objects.capture(root, relativePath)
        check(file.exists && file.identity === id)
        unchanged(stat, regular(path))
        tree.files.push({ relativePath, parentIdentity, file })
      }
    }
    if (expected) {
      for (const [key, name] of expected) if (!seen.has(key)) absent(prefix + name, parentIdentity)
    }
    unchanged(before, lstatSync(parent, { bigint: true }))
  }

  try {
    separate(root, objects.directory)
    const ids = directoryChain(root.displayPath, root)
    const parent = lstatSync(root.displayPath, { bigint: true })
    check(identity(parent) === root.identity)
    await visit(root.displayPath, "", parent)
    separate(root, objects.directory)
    const final = directoryChain(root.displayPath, root)
    check(ids.every((id, i) => id === final[i]))
    return tree
  } catch (error) {
    failure(error)
  }
}
