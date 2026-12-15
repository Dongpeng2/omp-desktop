import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import type { Delivery } from "../../shared/chat"
import type { Message } from "../../shared/session"
import type { TodoPhases } from "../../shared/todo"
import type { ResultAnchor } from "../notifications/store"
import { type ToolEvidence, toolMessage } from "../tools/evidence"
import { maxReassembledFrameBytes } from "./frames"
import { messageOf, visible } from "./history"
import type { JournalBoundary } from "./original"
import { check, journal, type Original, parseRow, readOriginal } from "./original"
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
  model_preset: true,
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

function inspectMessage(row: Record<string, unknown>, onUser?: Compare, tool = false) {
  const message = row.message
  record(message)
  // 숨은 내용도 모델 문맥으로 전달될 수 있다. 표시 여부보다 먼저 검사한다.
  const { role, content } = message
  // 과거 결과는 승인된 원시 경계에서, 새 결과는 live 대조기로 검증한다.
  if (tool && role === "toolResult") return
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
      else if (tool && role === "assistant" && block.type === "toolCall") continue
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

async function scan(
  original: Original,
  cwd: string,
  agent: string,
  prior?: JournalBoundary,
  offset?: number,
  onUser?: Compare,
  reader?: ReturnType<ToolEvidence["reader"]>,
  appendedRow?: (row: Record<string, unknown>) => void,
) {
  let result: Awaited<ReturnType<typeof journal>> | undefined
  await readOriginal(original, cwd, agent, async (handle, size) => {
    result = await journal(
      handle,
      size,
      original.storeKey,
      offset,
      (row, appended, linear, end) => {
        check(linear)
        if (appended) appendedRow?.(row)
        if (row.type !== "message") {
          if (typeof row.type !== "string" || !Object.hasOwn(metadata, row.type))
            throw new RpcError("unsupported")
          return
        }
        const tool = toolMessage(row.message)
        if (
          tool &&
          (!visible(row) || (!(appended && reader) && end > (prior?.offset ?? offset ?? 0)))
        )
          throw new RpcError("unsupported")
        if (appended) reader?.message(row.message)
        inspectMessage(row, appended ? onUser : undefined, tool)
      },
      prior ?? (offset !== undefined ? null : undefined),
    )
  })
  check(result)
  return result
}

export async function anchor(
  original: Original,
  cwd: string,
  agent: string,
  prior?: JournalBoundary,
): Promise<string> {
  const { offset, hash } = await scan(original, cwd, agent, prior)
  return JSON.stringify({ offset, hash })
}

function decodeMark(mark: string) {
  check(mark.length <= 256)
  const before = boundary.safeParse(parseRow(mark)).data
  check(before)
  return before
}

// 서명된 OMP는 set_todos 때 이력에 한 줄을 쓴다. 최초 기준점은 옮기지 않는다.
export async function verifyPrompt(
  original: Original,
  cwd: string,
  agent: string,
  prior: JournalBoundary | undefined,
  mark: string,
  phases?: TodoPhases,
) {
  if (!phases) {
    check(mark === (await anchor(original, cwd, agent, prior)))
    return
  }
  const before = decodeMark(mark)
  let edit: Record<string, unknown> | undefined
  const prefix = await scan(
    original,
    cwd,
    agent,
    prior,
    before.offset,
    undefined,
    undefined,
    (row) => {
      check(!edit)
      const { id, parentId, timestamp, runtime } = row
      record(runtime)
      const { version } = runtime
      check(
        (version === "19.6.0" || version === "19.6.1") &&
          isDeepStrictEqual(row, {
            id,
            parentId,
            timestamp,
            runtime: { version },
            type: "custom",
            customType: "user_todo_edit",
            data: { phases },
          }),
      )
      edit = row
    },
  )
  check(edit && prefix.hash === before.hash)
  return edit
}

export async function persisted(
  original: Original,
  cwd: string,
  agent: string,
  mark: string,
  consumed: readonly Consumed[],
  live?: ToolEvidence,
  approvedEdit?: Record<string, unknown>,
): Promise<{ ids: string[]; proof?: JournalBoundary; anchor?: ResultAnchor }> {
  const before = decodeMark(mark)
  let appended = 0
  const ids = new Set<string>()
  let matches = true
  const reader = live?.reader()
  const after = await scan(
    original,
    cwd,
    agent,
    undefined,
    before.offset,
    (text, steering) => {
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
    },
    reader,
    approvedEdit
      ? (row) => {
          if (++appended === 1) matches = isDeepStrictEqual(row, approvedEdit)
          else if (appended === 2) {
            const message = row.message
            matches &&=
              row.type === "message" &&
              visible(row) &&
              !!message &&
              typeof message === "object" &&
              "role" in message &&
              message.role === "user"
          } else if (!ids.size) matches = false
        }
      : undefined,
  )
  if (
    before.hash !== after.hash ||
    !matches ||
    (approvedEdit && appended < 2) ||
    !ids.size ||
    ids.size !== consumed.length ||
    (reader && !reader.complete())
  )
    return { ids: [] }
  check(after.proof)
  return {
    ids: [...ids],
    proof: live ? after.proof : undefined,
    anchor: { startOffset: before.offset, endOffset: after.proof.offset, digest: after.proof.hash },
  }
}

// 대화 전체를 검사하되 알림을 만든 실행 밖의 내용은 화면에 보내지 않는다.
export async function readResult(
  original: Original,
  cwd: string,
  agent: string,
  receipt: ResultAnchor,
) {
  const messages: Message[] = []
  const { startOffset, endOffset, digest } = receipt
  await readOriginal(original, cwd, agent, async (handle, size) => {
    await journal(
      handle,
      size,
      original.storeKey,
      startOffset,
      (row, appended, linear, end) => {
        check(linear)
        if (row.type !== "message") {
          if (typeof row.type !== "string" || !Object.hasOwn(metadata, row.type))
            throw new RpcError("unsupported")
          return
        }
        inspectMessage(row, undefined, toolMessage(row.message))
        if (!appended || end > endOffset || !visible(row)) return
        const message = messageOf(row.message)
        if (!message || message.role === "tool" || !message.text) return
        if (messages.length >= 256) throw new RpcError("unsupported")
        messages.push(message)
      },
      { offset: endOffset, hash: digest },
    )
  })
  return messages
}
