import { hash, randomUUID } from "node:crypto"
import { type BigIntStats, lstatSync, realpathSync } from "node:fs"
import { opendir } from "node:fs/promises"
import { join, parse, sep } from "node:path"
import { DesktopError } from "../ipc"
import { mcpCounts } from "../omp/mcp-counts"
import { profileHome } from "../omp/profile"
import { inspectRoot } from "../paths"
import { inspectFile, separate, validateName } from "../protection/objects"
import { assertOwner, type OwnerContext, type WorkspaceContext } from "../protection/records"
import { decodeFile } from "./codec"

function identity(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}`
}

function stamp(stat: BigIntStats) {
  return `${identity(stat)}:${stat.birthtimeNs}:${stat.ctimeNs}:${stat.mtimeNs}`
}

function checkName(name: string, path: string) {
  validateName(name)
  const { PI_CONFIG_DIR, PI_CODING_AGENT_DIR, XDG_CONFIG_HOME } = process.env
  if (
    /^(\.omp|\.pi)$/i.test(name) ||
    name.toLowerCase() === PI_CONFIG_DIR?.toLowerCase() ||
    path.toLowerCase() === PI_CODING_AGENT_DIR?.toLowerCase() ||
    /[\\/]\.config[\\/]omp$/i.test(path) ||
    (XDG_CONFIG_HOME && path.toLowerCase() === join(XDG_CONFIG_HOME, "omp").toLowerCase())
  )
    throw new DesktopError("denied")
}

function authorize(ctx: OwnerContext, signal?: AbortSignal) {
  if (signal?.aborted) throw new DesktopError("cancelled")
  assertOwner(ctx)
  separate(ctx.root, ctx.objects.directory)
  const path = ctx.root.displayPath
  if (process.platform === "win32" && !/^[a-z]:\\/i.test(path)) throw new DesktopError("denied")
  let parent = parse(path).root
  for (const name of path.slice(parent.length).split(sep)) {
    parent = join(parent, name)
    checkName(name, parent)
    if (!lstatSync(parent).isDirectory()) throw new DesktopError("denied")
  }
}

type Location = Pick<OwnerContext, "root" | "db">

function entry(ctx: Location, parent: string, name: string, volume: bigint) {
  const path = join(parent, name)
  const stat = lstatSync(path, { bigint: true })
  if (!stat.ino || stat.dev !== volume || stat.isSymbolicLink()) return
  if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1n)) return
  if (realpathSync.native(path) !== path) return
  if (stat.isDirectory()) {
    const key = process.platform === "win32" ? path.toLowerCase() : path
    if (
      ctx.db
        .prepare("SELECT 1 FROM workspaces WHERE retiredAt IS NULL AND (rootKey=? OR identity=?)")
        .get(key, identity(stat)) ||
      lstatSync(join(path, ".git"), { throwIfNoEntry: false })
    )
      return
  }
  return stat
}

function directory(ctx: Location, folder: string) {
  let path = ctx.root.displayPath
  let stat = lstatSync(path, { bigint: true })
  if (identity(stat) !== ctx.root.identity || !stat.isDirectory()) throw new DesktopError("stale")
  if (folder) {
    for (const name of folder.split("/")) {
      checkName(name, join(path, name))
      const child = entry(ctx, path, name, stat.dev)
      if (!child?.isDirectory()) throw new DesktopError("denied")
      path = join(path, name)
      stat = child
    }
  }
  return { path, stat }
}

function failure(error: unknown): never {
  if (error instanceof DesktopError) throw error
  if (error instanceof Error && "code" in error) {
    if (error.code === "ENOENT") throw new DesktopError("notFound")
    if (error.code === "EPERM" || error.code === "EACCES") throw new DesktopError("denied")
  }
  throw new DesktopError("io")
}

// 호출자가 루트 접근을 승인한 뒤 경로·중첩 작업 위치만 검사한다.
export function assertDocumentPath(ctx: Location, path: string) {
  const slash = path.lastIndexOf("/")
  if (slash === 0) throw new DesktopError("invalid")
  const parent = directory(ctx, slash < 0 ? "" : path.slice(0, slash))
  const name = path.slice(slash + 1)
  checkName(name, join(parent.path, name))
}

// 게시 중에는 대상이 분리될 수 있다. 파일 자체는 읽기·게시 담당자가 검증한다.
export function assertDocument(ctx: OwnerContext, path: string): void {
  try {
    authorize(ctx)
    assertDocumentPath(ctx, path)
  } catch (error) {
    failure(error)
  }
}

// 일반 탐색에서는 .omp 전체를 계속 거부한다. 이 경로는 원문을 반환하지 않는다.
export async function inspectMcp(ctx: WorkspaceContext) {
  const generation = ctx.generation
  function folder() {
    if (ctx.generation !== generation) throw new DesktopError("stale")
    authorize(ctx)
    const home = profileHome(process.env)
    const { PI_CODING_AGENT_DIR, PI_CONFIG_DIR, XDG_CONFIG_HOME } = process.env
    if (
      inspectRoot(home).identity === ctx.root.identity ||
      (PI_CODING_AGENT_DIR !== undefined && PI_CODING_AGENT_DIR !== join(home, ".omp", "agent")) ||
      (PI_CONFIG_DIR !== undefined && PI_CONFIG_DIR !== ".omp") ||
      (XDG_CONFIG_HOME !== undefined && XDG_CONFIG_HOME !== join(home, ".config"))
    )
      throw new DesktopError("denied")
    const { path, stat } = directory(ctx, "")
    if (!lstatSync(join(path, ".omp"), { throwIfNoEntry: false })) return
    const dir = entry(ctx, path, ".omp", stat.dev)
    if (!dir?.isDirectory()) throw new DesktopError("denied")
    return identity(dir)
  }
  try {
    const parent = folder()
    if (!parent) return null
    const file = await inspectFile(ctx.root, ".omp/mcp.json", 256 * 1024)
    if (file.parentIdentity !== parent || folder() !== parent) throw new DesktopError("conflict")
    return file.bytes ? mcpCounts(file.bytes) : null
  } catch (error) {
    failure(error)
  }
}

type Item = { path: string; directory: boolean; text?: string; line?: number; column?: number }

async function content(ctx: OwnerContext, path: string, parent: BigIntStats, file: BigIntStats) {
  try {
    const { bytes, parentIdentity, before } = await inspectFile(ctx.root, path, 1024 * 1024)
    if (
      !bytes ||
      !before.exists ||
      before.identity !== identity(file) ||
      parentIdentity !== identity(parent)
    )
      throw new DesktopError("stale")
    return { text: decodeFile(bytes).text, sha256: before.sha256 }
  } catch (error) {
    if (error instanceof DesktopError && error.code === "unsupported") return null
    throw error
  }
}

type Position = { index: number; line: number; column: number }
type Frame = {
  version: string
  offset: number
  resume?: Position & { version: string; sha256: string }
}

// 페이지 사이에는 조회 본문·폴더 핸들 없이 범위 지문과 탐색 위치만 보관한다.
const cursors = new Map<string, { scope: string; frames: Frame[] }>()

function* hits(text: string, pattern: RegExp, resume?: Position) {
  let line = resume?.line ?? 1
  let i = resume?.index ?? 0
  let start = i - (resume?.column ?? 1) + 1
  pattern.lastIndex = i
  for (const match of text.matchAll(pattern)) {
    while (i < match.index) {
      const char = text[i++]
      if (char !== "\r" && char !== "\n") continue
      if (char === "\r" && text[i] === "\n") i++
      start = i
      line++
    }
    yield { text: match[0], index: match.index, line, column: match.index - start + 1 }
  }
}

async function browse(
  ctx: OwnerContext,
  base: string,
  after?: string,
  signal?: AbortSignal,
  pattern?: RegExp,
) {
  const { projectId, workspaceId, sessionId, generation, root } = ctx
  const scope = hash(
    "sha256",
    JSON.stringify([
      projectId,
      workspaceId,
      sessionId,
      generation,
      root.identity,
      base,
      pattern?.source,
    ]),
  )
  const cursor = after === undefined ? undefined : cursors.get(after)
  if (after !== undefined && cursor?.scope !== scope) throw new DesktopError("stale")
  const frames = cursor?.frames ?? []
  if (after !== undefined) cursors.delete(after)
  const limit = 100
  let remaining = 128
  let bytes = 0
  const items: Item[] = []
  const checks: (() => void)[] = []
  let skipped = 0
  let unsupported = 0

  async function visit(folder: string, depth: number): Promise<boolean> {
    const { path, stat } = directory(ctx, folder)
    const version = stamp(stat)
    const frame = frames[depth] ?? { version, offset: 0 }
    if (frame.version !== version) throw new DesktopError("stale")
    frames[depth] = frame
    let offset = 0
    const current = () => {
      if (stamp(directory(ctx, folder).stat) !== version) throw new DesktopError("stale")
    }
    checks.push(current)
    for await (const { name } of await opendir(path)) {
      if (signal?.aborted) throw new DesktopError("cancelled")
      if (offset++ < frame.offset) continue
      if (remaining-- === 0 || bytes >= 8 * 1024 * 1024 || items.length === limit) return true
      frame.offset = offset
      if (pattern) authorize(ctx, signal)
      current()
      try {
        checkName(name, join(path, name))
      } catch (error) {
        if (!(error instanceof DesktopError)) throw error
        skipped++
        continue
      }
      const child = entry(ctx, path, name, stat.dev)
      const relative = folder ? `${folder}/${name}` : name
      if (frames[depth + 1] && !child?.isDirectory()) throw new DesktopError("stale")
      if (frame.resume && (!child || stamp(child) !== frame.resume.version))
        throw new DesktopError("stale")
      if (!child) {
        skipped++
        continue
      }
      const before = items.length
      checks.push(() => {
        const final = entry(ctx, path, name, stat.dev)
        if (!final || stamp(final) !== stamp(child)) throw new DesktopError("stale")
      })
      if (!pattern) items.push({ path: relative, directory: child.isDirectory() })
      else if (child.isDirectory()) {
        if (depth === 64) unsupported++
        else if (await visit(relative, depth + 1)) {
          frame.offset--
          return true
        }
      } else {
        const file = await content(ctx, relative, stat, child)
        authorize(ctx, signal)
        current()
        if (frame.resume && file?.sha256 !== frame.resume.sha256) throw new DesktopError("stale")
        if (!file) unsupported++
        else {
          bytes += Number(child.size)
          for (const { index, line, column, text } of hits(file.text, pattern, frame.resume)) {
            if (items.length === limit) {
              frame.offset--
              frame.resume = { index, line, column, version: stamp(child), sha256: file.sha256 }
              return true
            }
            items.push({ path: relative, directory: false, text, line, column })
          }
          frame.resume = undefined
        }
        if (items.length === before && name.match(pattern))
          items.push({ path: relative, directory: false })
      }
    }
    frames.pop()
    return false
  }

  try {
    authorize(ctx, signal)
    const truncated = await visit(base, 0)
    authorize(ctx, signal)
    for (const check of checks) check()
    const next = truncated ? randomUUID() : undefined
    if (next) {
      if (cursors.size >= 32) cursors.delete(cursors.keys().next().value as string)
      cursors.set(next, { scope, frames })
    }
    return { items, skipped, unsupported, truncated, next }
  } catch (error) {
    failure(error)
  }
}

export function listFolder(
  ctx: OwnerContext,
  folder: string,
  after?: string,
  signal?: AbortSignal,
) {
  return browse(ctx, folder, after, signal)
}

export async function searchFiles(
  ctx: OwnerContext,
  query: string,
  signal?: AbortSignal,
  after?: string,
) {
  if (!query || query.length > 256 || !query.isWellFormed() || /[\r\n\0]/.test(query))
    throw new DesktopError("invalid")
  return browse(
    ctx,
    "",
    after,
    signal,
    new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"),
  )
}
