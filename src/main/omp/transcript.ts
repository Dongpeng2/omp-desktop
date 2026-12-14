import { createHash } from "node:crypto"
import type { FileHandle } from "node:fs/promises"
import { z } from "zod"
import type { Delivery } from "../../shared/chat"
import { maxReassembledFrameBytes } from "./frames"
import { messageOf, visible } from "./history"
import { check, type Original, parseRow, readOriginal } from "./original"
import { RpcError } from "./rpc"

const boundary = z.strictObject({
  offset: z.int().positive().max(maxReassembledFrameBytes),
  hash: z.string().length(64),
})
type Consumed = { id: string; body: string; kind: Delivery }
type Compare = (text: string | undefined, steering: boolean) => void
const metadata: Record<string, true> = {
  custom: true,
  model_change: true,
  thinking_level_change: true,
  service_tier_change: true,
  title_change: true,
  session_info: true,
  compaction: true,
  label: true,
}

function record(value: unknown): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value))
}

function inspectMessage(row: Record<string, unknown>, onUser?: Compare) {
  const message = row.message
  record(message)
  // 숨은 내용도 모델 문맥으로 전달될 수 있다. 표시 여부보다 먼저 검사한다.
  const { role, content } = message
  if (
    (role !== "user" && role !== "assistant") ||
    "attachments" in message ||
    "images" in message ||
    "files" in message
  )
    throw new RpcError("unsupported")
  let hidden = false
  if (typeof content !== "string") {
    check(Array.isArray(content))
    for (const block of content) {
      record(block)
      if (onUser && !visible(block)) hidden = true
      if (block.type === "text") check(typeof block.text === "string")
      else if (role === "assistant" && block.type === "thinking")
        check(typeof block.thinking === "string")
      else throw new RpcError("unsupported")
    }
  }
  if (!onUser || role !== "user" || !visible(row)) return
  const ordinary = messageOf(message)
  if (!ordinary?.text) return
  check(message.steering === undefined || typeof message.steering === "boolean")
  onUser(hidden ? undefined : ordinary.text, message.steering === true)
}

// LF까지의 원시 바이트만 전달한다. readLines는 마지막 줄의 잘림과 손상된 UTF-8을 구분하지 않는다.
async function readLines(
  handle: FileHandle,
  size: number,
  visit: (bytes: Buffer, at: number) => void,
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
    const { bytesRead } = await handle.read(buffer, used, buffer.length - used, position)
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

async function scan(
  original: Original,
  cwd: string,
  agent: string,
  offset?: number,
  onUser?: Compare,
) {
  const hash = createHash("sha256").update(original.storeKey).update("\0")
  let length = 0
  await readOriginal(original, cwd, agent, async (handle, size) => {
    if (size > maxReassembledFrameBytes) throw new RpcError("unsupported")
    length = offset ?? Number(size)
    check(length <= size)
    let line = 0
    const entries = new Set<string>()
    let parent: string | null = null
    await readLines(handle, Number(size), (bytes, at) => {
      if (at < length) {
        check(at + bytes.length <= length)
        hash.update(bytes)
      }
      // 제목 슬롯과 헤더는 readOriginal에서 같은 핸들로 검증했다.
      if (++line <= 2) {
        check(at < length)
        return
      }
      const row = parseRow(bytes)
      record(row)
      // 현재 전송 경로는 한 줄기만 추가한다. 분기나 중복은 원래 요청에 귀속할 수 없다.
      check(
        typeof row.id === "string" &&
          row.id.length > 0 &&
          row.id.length <= 128 &&
          !entries.has(row.id),
      )
      check(
        row.parentId === parent &&
          typeof row.timestamp === "string" &&
          Number.isFinite(Date.parse(row.timestamp)),
      )
      entries.add(row.id)
      parent = row.id
      if (row.type === "message") inspectMessage(row, at >= length ? onUser : undefined)
      else if (typeof row.type !== "string" || !Object.hasOwn(metadata, row.type))
        throw new RpcError("unsupported")
    })
    check(line >= 2)
  })
  return { offset: length, hash: hash.digest("hex") }
}

export async function anchor(original: Original, cwd: string, agent: string): Promise<string> {
  return JSON.stringify(await scan(original, cwd, agent))
}

export async function persisted(
  original: Original,
  cwd: string,
  agent: string,
  mark: string,
  consumed: readonly Consumed[],
): Promise<string[]> {
  check(mark.length <= 256)
  const before = boundary.safeParse(parseRow(mark)).data
  check(before)
  const ids = new Set<string>()
  let matches = true
  const after = await scan(original, cwd, agent, before.offset, (text, steering) => {
    const request = consumed[ids.size]
    const kind = steering ? "steer" : ids.size === 0 ? "prompt" : "followUp"
    if (
      !request ||
      request.body !== text ||
      ids.has(request.id) ||
      request.kind !== kind ||
      (ids.size === 0 && steering)
    ) {
      matches = false
      return
    }
    ids.add(request.id)
  })
  return before.hash === after.hash && matches && ids.size === consumed.length ? [...ids] : []
}
