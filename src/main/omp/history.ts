import { z } from "zod"
import { type Message, type Page, pageSchema } from "../../shared/session"
import { type Rpc, RpcError } from "./rpc"

const limit = 256
const cursorId = z.string().min(1).max(256)
const cursorPayload = z.strictObject({
  version: z.literal(1),
  sessionId: cursorId,
  leafId: cursorId.nullable(),
  messageCount: z.int().positive(),
  offset: z.int().positive(),
})
const utf8 = new TextDecoder("utf-8", { fatal: true })
const wireMessage = z.object({
  role: z.string(),
  content: z.unknown().optional(),
  stopReason: z.string().optional(),
  attribution: z.string().optional(),
  display: z.boolean().optional(),
  hidden: z.boolean().optional(),
  synthetic: z.boolean().optional(),
  private: z.boolean().optional(),
})
const wirePage = z.object({
  messages: z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= limit),
  totalMessages: pageSchema.shape.totalMessages,
  nextCursor: pageSchema.shape.nextCursor,
})

// 19.6.0의 다음 페이지 커서는 v1 스냅샷과 아직 읽지 않은 첫 위치를 담는다.
function decodeCursor(value: string | undefined, code: "invalid" | "unsupported") {
  if (value === undefined) return
  if (!value || value.length > 2048) throw new RpcError(code)
  const bytes = Buffer.from(value, "base64url")
  if (bytes.toString("base64url") !== value) throw new RpcError(code)
  let data: unknown
  try {
    data = JSON.parse(utf8.decode(bytes))
  } catch {
    throw new RpcError(code)
  }
  const result = cursorPayload.safeParse(data)
  if (!result.success || result.data.offset >= result.data.messageCount) throw new RpcError(code)
  return result.data
}

export function visible(value: Record<string, unknown>) {
  const { display = true, hidden = false, synthetic = false, private: confidential = false } = value
  return display === true && hidden === false && synthetic === false && confidential === false
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) throw new RpcError("unsupported")
  let text = ""
  for (const block of content) {
    if (typeof block?.type !== "string") throw new RpcError("unsupported")
    if (block.type !== "text" || !visible(block)) continue
    if (typeof block.text !== "string") throw new RpcError("unsupported")
    text += block.text
  }
  return text
}

export function messageOf(source: unknown): Message | undefined {
  const parsed = wireMessage.safeParse(source)
  if (!parsed.success) throw new RpcError("unsupported")
  const row = parsed.data
  if (!visible(row)) return
  const { role, content, stopReason, attribution } = row
  if (role === "toolResult" || role === "tool") return { role: "tool", text: "" }
  if (role !== "user" && role !== "assistant") return
  if (role === "user" && attribution !== undefined && attribution !== "user") return
  if (stopReason === "error") return
  const message: Message = { role, text: textOf(content) }
  if (role === "assistant" && stopReason === "aborted") message.stopped = true
  return message
}

export async function history(rpc: Rpc, cursor?: string): Promise<Page> {
  const previous = decodeCursor(cursor, "invalid")
  const result = wirePage.safeParse(await rpc.request("get_messages_page", { limit, cursor }))
  if (!result.success) throw new RpcError("unsupported")
  const { messages: rows, totalMessages, nextCursor } = result.data
  const next = decodeCursor(nextCursor, "unsupported")
  // 숨은 항목도 원본 페이지의 위치에 포함된다.
  const end = (previous?.offset ?? 0) + rows.length
  if (
    (!rows.length && totalMessages !== 0) ||
    (previous && previous.messageCount !== totalMessages) ||
    (next && next.messageCount !== totalMessages) ||
    (next &&
      previous &&
      (next.sessionId !== previous.sessionId || next.leafId !== previous.leafId)) ||
    end !== (next?.offset ?? totalMessages)
  )
    throw new RpcError("unsupported")

  const messages: Message[] = []
  for (const source of rows) {
    const message = messageOf(source)
    if (message) messages.push(message)
  }
  return { ...result.data, messages }
}
