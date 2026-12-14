import { createHash } from "node:crypto"
import { lstatSync } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { basename, dirname, join, parse, resolve } from "node:path"
import { z } from "zod"
import { DesktopError } from "../ipc"
import { inspectRoot, within } from "../paths"
import { maxReassembledFrameBytes } from "./frames"
import { type Rpc, RpcError } from "./rpc"

export type Original = { storeKey: string; ompSessionId: string; title: string }

const sessionId = z.union([z.uuidv4(), z.uuidv7()])
const lease = z.strictObject({ held: z.array(sessionId), unknown: z.array(sessionId) })
const state = z.object({
  sessionId,
  sessionFile: z.string().max(32767),
  sessionName: z.string().max(4096).optional(),
  messageCount: z.int().nonnegative(),
  model: z
    .object({ provider: z.string().max(256), id: z.string().max(1024), name: z.string().max(1024) })
    .optional(),
  thinkingLevel: z.string().max(128).optional(),
})
const slot = z.object({
  type: z.literal("title"),
  v: z.literal(1),
  title: z.string(),
  updatedAt: z.string(),
  source: z.enum(["user", "auto"]).optional(),
  pad: z.string(),
})
const session = z.object({
  type: z.literal("session"),
  version: z.literal(3),
  id: sessionId,
  cwd: z.string(),
  additionalDirectories: z.tuple([]).optional(),
})

export function check(condition: unknown): asserts condition {
  if (!condition) throw new RpcError("conflict")
}

const locator = z.strictObject({
  file: z.string().max(32767),
  parent: z.string(),
  identity: z.string(),
})
const switched = z.object({ cancelled: z.literal(false) })

export function parseRow(data: Uint8Array | string): unknown {
  try {
    return JSON.parse(
      typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data),
    )
  } catch {
    throw new RpcError("conflict")
  }
}

// 현재 형식은 고정 길이 256바이트의 제목 슬롯과 v3 헤더로 시작한다.
async function readTitle(handle: FileHandle, id: string, cwd: string, guard?: () => void) {
  let prefix = Buffer.allocUnsafe(16384)
  let offset = 0
  for (;;) {
    guard?.()
    const { bytesRead } = await handle.read(prefix, offset, prefix.length - offset, offset)
    guard?.()
    check(bytesRead)
    const end = offset + bytesRead
    const lf = prefix.subarray(0, end).indexOf(10, Math.max(256, offset))
    if (lf !== -1) {
      check(prefix.indexOf(10) === 255)
      const title = slot.safeParse(parseRow(prefix.subarray(0, 255))).data
      const header = session.safeParse(parseRow(prefix.subarray(256, lf))).data
      check(title && header?.id === id && header.cwd === cwd)
      return title.title
    }
    offset = end
    if (end === prefix.length) {
      check(end < 1024 * 1024)
      const larger = Buffer.allocUnsafe(end * 2)
      prefix.copy(larger)
      prefix = larger
    }
  }
}

function store(file: string, id: string) {
  const folder = dirname(file)
  const { root } = parse(file)
  check(root && !/^[\\/]{2}/.test(file) && resolve(file) === file)
  check(/^[\w-]+\.jsonl$/.test(basename(file)) && file.endsWith(`${id}.jsonl`))
  check(within(root, folder.slice(root.length)) === folder)
  return inspectRoot(folder).identity
}

function metadata(file: string) {
  try {
    return lstatSync(file, { bigint: true, throwIfNoEntry: false })
  } catch {
    throw new RpcError("io")
  }
}

function requireLocation(file: string, agent?: string) {
  if (!agent || dirname(dirname(file)) !== join(agent, "sessions")) throw new RpcError("denied")
}

// LF까지의 원시 바이트만 전달한다. readLines는 마지막 줄의 잘림과 손상된 UTF-8을 구분하지 않는다.
async function readLines(
  handle: FileHandle,
  size: number,
  visit: (bytes: Buffer, at: number) => void,
  guard?: () => void,
) {
  let buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size))
  let used = 0
  let position = 0
  while (position < size) {
    if (used === buffer.length) {
      if (used >= 8 * 1024 * 1024) throw new RpcError("unsupported")
      const larger = Buffer.allocUnsafe(used * 2)
      buffer.copy(larger)
      buffer = larger
    }
    guard?.()
    const { bytesRead } = await handle.read(buffer, used, buffer.length - used, position)
    guard?.()
    check(bytesRead && position + bytesRead <= size)
    const data = buffer.subarray(0, used + bytesRead)
    let start = 0
    for (let lf = data.indexOf(10, used); lf !== -1; lf = data.indexOf(10, start)) {
      visit(data.subarray(start, lf + 1), position - used + start)
      start = lf + 1
    }
    used = data.length - start
    if (used && start) data.copy(buffer, 0, start)
    position += bytesRead
  }
  check(!used)
}

const entryTypes = new Set([
  "message",
  "model_usage",
  "thinking_level_change",
  "model_change",
  "service_tier_change",
  "model_preset",
  "sampling_change",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "label",
  "title_change",
  "ttsr_injection",
  "session_init",
  "mode_change",
  "credential_pin",
  "reset_boundary",
])

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export type JournalBoundary = { offset: number; hash: string }
type Entry = (row: Record<string, unknown>, appended: boolean, linear: boolean, end: number) => void
// 제목을 제외한 헤더와 각 엔트리. bytes는 다음 읽기에서 재사용한다.
type Raw = {
  check: () => void
  visit: (bytes: Buffer, at: number, row?: Record<string, unknown>) => void
}

// 같은 파일 핸들에서 원본과 이전 경계까지의 해시를 함께 확인한다.
export async function journal(
  handle: FileHandle,
  size: bigint,
  storeKey: string,
  offset?: number,
  visit?: Entry,
  prior?: JournalBoundary | null,
  raw?: Raw,
) {
  if (size > maxReassembledFrameBytes) throw new RpcError("unsupported")
  const hash = createHash("sha256").update(storeKey).update("\0")
  const length = offset ?? Number(size)
  check(length <= size)
  // 도구 이력의 경계만 제목 변경을 허용한다. 전송 전후 원시 해시에는 제목도 포함한다.
  const stable = prior === undefined ? undefined : hash.copy()
  if (prior) check(prior.offset > 256 && prior.offset <= size)
  let verified = !prior
  const entries = new Set<string>()
  let line = 0,
    last: string | null = null
  const inspect = (bytes: Buffer, at: number) => {
    raw?.check()
    if (at < length) {
      check(at + bytes.length <= length)
      hash.update(bytes)
    }
    const end = at + bytes.length
    if (stable && at > 0) {
      stable.update(bytes)
      if (end === prior?.offset) verified = stable.copy().digest("hex") === prior.hash
    }
    if (++line <= 2) {
      check(at < length)
      if (line === 2) raw?.visit(bytes, at)
      return
    }
    const row = parseRow(bytes)
    check(record(row) && typeof row.type === "string")
    if (!entryTypes.has(row.type)) throw new RpcError("unsupported")
    check(
      typeof row.id === "string" &&
        row.id.length > 0 &&
        row.id.length <= 128 &&
        !entries.has(row.id),
    )
    check(row.parentId === null || (typeof row.parentId === "string" && entries.has(row.parentId)))
    check(typeof row.timestamp === "string" && Number.isFinite(Date.parse(row.timestamp)))
    if (row.type === "message") {
      const m = row.message
      check(record(m) && typeof m.role === "string")
      // OMP는 이 재생 정보를 제거하며 활성화 시 기존 파일을 다시 쓴다.
      if (
        m.role === "assistant" &&
        m.provider === "github-copilot" &&
        record(m.providerPayload) &&
        m.providerPayload.type === "openaiResponsesHistory"
      )
        throw new RpcError("unsupported")
    }
    visit?.(row, at >= length, row.parentId === last, end)
    raw?.visit(bytes, at, row)
    entries.add(row.id)
    last = row.id
  }
  await readLines(handle, Number(size), inspect, raw?.check)
  check(line >= 2 && verified)
  return {
    offset: length,
    hash: hash.digest("hex"),
    proof: stable && { offset: Number(size), hash: stable.digest("hex") },
  }
}

type Inspect = (handle: FileHandle, size: bigint) => Promise<void>

async function original(
  file: string,
  id: string,
  cwd: string,
  parent: string,
  expected?: string,
  inspect?: Inspect,
  guard?: () => void,
) {
  check(store(file, id) === parent)
  const before = metadata(file)
  if (!before) throw new RpcError("notFound")
  check(before.isFile() && before.nlink === 1n)
  const storeKey = JSON.stringify({ file, parent, identity: `${before.dev}:${before.ino}` })
  check(expected === undefined || expected === storeKey)
  const folder = dirname(file)
  check(within(folder, basename(file)) === file)
  try {
    guard?.()
    const handle = await open(file, "r")
    try {
      guard?.()
      const stat = await handle.stat({ bigint: true })
      guard?.()
      check(
        stat.isFile() &&
          stat.ino &&
          stat.nlink === 1n &&
          before.dev === stat.dev &&
          before.ino === stat.ino,
      )
      const title = await readTitle(handle, id, cwd, guard)
      guard?.()
      if (inspect) {
        await inspect(handle, stat.size)
        guard?.()
      }
      check(store(file, id) === parent)
      const actual = metadata(file)
      check(actual && actual.dev === stat.dev && actual.ino === stat.ino && actual.nlink === 1n)
      if (inspect)
        check(
          actual.size === stat.size &&
            actual.mtimeNs === stat.mtimeNs &&
            actual.ctimeNs === stat.ctimeNs,
        )
      guard?.()
      return { storeKey, ompSessionId: id, title }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error instanceof RpcError || (guard && error instanceof DesktopError)) throw error
    throw new RpcError("io")
  }
}

export async function readOriginal(
  saved: Original,
  cwd: string,
  agent: string,
  inspect: Inspect,
  guard?: () => void,
) {
  const target = locator.safeParse(parseRow(saved.storeKey)).data
  check(target)
  requireLocation(target.file, agent)
  guard?.()
  const actual = await original(
    target.file,
    saved.ompSessionId,
    cwd,
    target.parent,
    saved.storeKey,
    inspect,
    guard,
  )
  guard?.()
  check(actual.title === saved.title)
}

export class SessionSource {
  constructor(
    private readonly rpc: Pick<Rpc, "request">,
    private readonly cwd: string,
    private readonly seed: string,
    private readonly agent?: string,
  ) {}

  private async state() {
    const { data } = state.safeParse(await this.rpc.request("get_state"))
    check(data)
    return data
  }

  private async active(saved: Original, inspect?: Inspect) {
    const current = await this.state()
    const target = locator.safeParse(parseRow(saved.storeKey)).data
    check(target && current.sessionId === saved.ompSessionId && current.sessionFile === target.file)
    requireLocation(target.file, this.agent)
    const confirmed = await original(
      target.file,
      current.sessionId,
      this.cwd,
      target.parent,
      saved.storeKey,
      inspect,
    )
    check(confirmed.title === (current.sessionName ?? ""))
    return { ...confirmed, model: current.model, thinking: current.thinkingLevel }
  }

  async verify(saved: Original): Promise<void> {
    const current = await this.active(saved)
    check(current.title === saved.title)
  }

  async open(saved?: Original) {
    const initial = await this.state()
    check(initial.sessionId === this.seed && !initial.messageCount && !initial.sessionName)
    const file = initial.sessionFile
    requireLocation(file, this.agent)
    const parent = store(file, this.seed)
    check(!metadata(file))
    if (saved) {
      await this.ensureFree(saved)
      const target = locator.safeParse(parseRow(saved.storeKey)).data
      check(
        target &&
          target.parent === parent &&
          dirname(target.file) === dirname(file) &&
          saved.ompSessionId !== this.seed,
      )
      let before: Awaited<ReturnType<typeof journal>> | undefined
      await original(
        target.file,
        saved.ompSessionId,
        this.cwd,
        parent,
        saved.storeKey,
        async (handle, size) => {
          before = await journal(handle, size, saved.storeKey)
        },
      )
      check(before)
      const { offset, hash } = before
      const result = await this.rpc.request("switch_session", { sessionPath: target.file })
      check(switched.safeParse(result).success)
      return this.active(saved, async (handle, size) => {
        const actual = await journal(
          handle,
          size,
          saved.storeKey,
          offset,
          (row, appended, linear) => {
            if (appended)
              check(linear && row.type === "custom" && row.customType === "session_activation")
          },
        )
        check(hash === actual.hash)
      })
    }
    check(switched.safeParse(await this.rpc.request("new_session")).success)
    const current = await this.state()
    check(
      current.sessionId !== this.seed &&
        !current.messageCount &&
        dirname(current.sessionFile) === dirname(file),
    )
    const created = await original(current.sessionFile, current.sessionId, this.cwd, parent)
    check(created.title === (current.sessionName ?? ""))
    return { ...created, model: current.model, thinking: current.thinkingLevel }
  }

  async rename(saved: Original, title: string): Promise<string> {
    const name = title.trim().replace(/\s+/gu, " ")
    // 19.6.0의 user 슬롯 256바이트 중 따옴표를 제외한 메타데이터와 LF가 96바이트다.
    if (
      name.length === 0 ||
      !name.isWellFormed() ||
      /\p{Cc}/u.test(name) ||
      Buffer.byteLength(JSON.stringify(name)) > 160
    )
      throw new RpcError("invalid")
    await this.verify(saved)
    const result = await this.rpc.request("set_session_name", { name })
    check(result === undefined)
    const confirmed = await this.active(saved)
    check(confirmed.title === name)
    return confirmed.title
  }

  async ensureFree(saved: Original): Promise<void> {
    const id = saved.ompSessionId
    if (!sessionId.safeParse(id).success) throw new RpcError("invalid")
    const { data } = lease.safeParse(
      await this.rpc.request("get_session_lease", { sessionIds: [id] }),
    )
    if (!data || data.unknown.length || data.held.some((other) => other !== id))
      throw new RpcError("io")
    if (data.held.length) throw new RpcError("busy")
  }
}
