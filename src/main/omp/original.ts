import { lstatSync } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { basename, dirname, join, parse, resolve } from "node:path"
import { z } from "zod"
import { inspectRoot, within } from "../paths"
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

// Desktop에서 생성한 19.6.0 원본: 256바이트 제목 슬롯 다음의 v3 헤더까지만 해석한다.
async function readTitle(handle: FileHandle, id: string, cwd: string) {
  let prefix = Buffer.allocUnsafe(16384)
  let offset = 0
  for (;;) {
    const { bytesRead } = await handle.read(prefix, offset, prefix.length - offset)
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

type Inspect = (handle: FileHandle, size: bigint) => Promise<void>

async function original(
  file: string,
  id: string,
  cwd: string,
  parent: string,
  expected?: string,
  inspect?: Inspect,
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
    const handle = await open(file, "r")
    try {
      const stat = await handle.stat({ bigint: true })
      check(
        stat.isFile() &&
          stat.ino &&
          stat.nlink === 1n &&
          before.dev === stat.dev &&
          before.ino === stat.ino,
      )
      const title = await readTitle(handle, id, cwd)
      if (inspect) await inspect(handle, stat.size)
      check(store(file, id) === parent)
      const actual = metadata(file)
      check(actual && actual.dev === stat.dev && actual.ino === stat.ino && actual.nlink === 1n)
      if (inspect)
        check(
          actual.size === stat.size &&
            actual.mtimeNs === stat.mtimeNs &&
            actual.ctimeNs === stat.ctimeNs,
        )
      return { storeKey, ompSessionId: id, title }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError("io")
  }
}

export async function readOriginal(saved: Original, cwd: string, agent: string, inspect: Inspect) {
  const target = locator.safeParse(parseRow(saved.storeKey)).data
  check(target)
  requireLocation(target.file, agent)
  const actual = await original(
    target.file,
    saved.ompSessionId,
    cwd,
    target.parent,
    saved.storeKey,
    inspect,
  )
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

  private async active(saved: Original) {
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
      await original(target.file, saved.ompSessionId, this.cwd, parent, saved.storeKey)
      const result = await this.rpc.request("switch_session", { sessionPath: target.file })
      check(switched.safeParse(result).success)
      return this.active(saved)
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
