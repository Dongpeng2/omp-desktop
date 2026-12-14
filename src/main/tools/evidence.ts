import { createHash, type Hash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { visible } from "../omp/history"
import { type Frame, RpcError } from "../omp/rpc"
import { hostInput, type ToolMode } from "./registry"

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function toolMessage(value: unknown): boolean {
  return (
    record(value) &&
    (value.role === "toolResult" ||
      (value.role === "assistant" &&
        Array.isArray(value.content) &&
        value.content.some((block) => record(block) && block.type === "toolCall")))
  )
}

const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{C}\p{Default_Ignorable_Code_Point}]+$/u)
const call = z.strictObject({
  type: z.literal("toolCall"),
  id: identifier,
  name: z.string(),
  arguments: z.unknown(),
  partialArgs: z.string().max(16 * 1024 * 1024),
  streamIndex: z.int().nonnegative().optional(),
})
const ask = z.strictObject({ html: z.string().min(1).max(65536) })

function argumentsOf(mode: ToolMode, toolName: string, args: unknown) {
  if (toolName === "ask") return ask.safeParse(args).data
  if (toolName === "desk_change" && mode !== "implement") return
  if (toolName === "desk_plan" && mode !== "plan") return
  return hostInput.safeParse({ toolName, args }).data?.args
}

function matchesPartial(partial: string, args: unknown) {
  let parsed: unknown
  try {
    parsed = JSON.parse(partial)
  } catch {
    return false
  }
  return isDeepStrictEqual(parsed, args)
}

function text(max: number) {
  return z
    .string()
    .max(max, { abort: true })
    .refine(
      (value) =>
        !/[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value) &&
        !/[\p{Cc}--[\t\r\n]]/v.test(value),
    )
}

const answer = z.strictObject({ name: text(80), question: text(512), answer: text(65536) })
const answers = z
  .custom<z.input<typeof answer>[]>((value) => Array.isArray(value) && value.length <= 32)
  .pipe(z.array(answer))
const maxBytes = 256 * 1024
const block = z.strictObject({ type: z.literal("text"), text: text(maxBytes) })
const output = z.strictObject({
  content: z
    .custom<z.input<typeof block>[]>(
      (value) => Array.isArray(value) && value.length > 0 && value.length <= 64,
    )
    .pipe(z.array(block))
    .refine(
      (blocks) => blocks.reduce((size, item) => size + Buffer.byteLength(item.text), 0) <= maxBytes,
    ),
  details: z.union([z.strictObject({}), z.strictObject({ answers })]).optional(),
})
const identity = { toolCallId: identifier, toolName: z.string() }
const result = z.strictObject({
  role: z.literal("toolResult"),
  ...identity,
  ...output.shape,
  isError: z.boolean(),
  timestamp: z.int().nonnegative().optional(),
})
const start = z.strictObject({
  type: z.literal("tool_execution_start"),
  ...identity,
  args: z.unknown(),
})
const end = z.strictObject({
  type: z.literal("tool_execution_end"),
  ...identity,
  result: output.extend({ isError: z.literal(true).optional() }),
  isError: z.boolean(),
})

type Observation = {
  name: string
  input: string
  declared: boolean
  started: boolean
  end?: string
  result?: string
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function resultDigest(
  name: string,
  isError: boolean,
  { content, details }: z.infer<typeof output>,
) {
  if (name !== "ask" && details && "answers" in details) return
  return digest([isError, content, details])
}

export class ToolEvidence {
  private readonly hash = createHash("sha256")
  private readonly calls = new Map<string, Observation>()
  private pending = 0
  private failed = false

  constructor(private readonly mode: ToolMode) {}

  private input(id: string, name: string, args: unknown, side: "declared" | "started") {
    const input = digest(args)
    const current = this.calls.get(id)
    if (current) {
      if (current[side] || current.name !== name || current.input !== input) return false
      current[side] = true
    } else {
      if (this.calls.size >= 256) return false
      this.calls.set(id, {
        name,
        input,
        declared: side === "declared",
        started: side === "started",
      })
    }
    if (side === "declared") this.pending++
    return true
  }

  private output(id: string, name: string, signature: string, side: "result" | "end") {
    const current = this.calls.get(id)
    if (!current?.started || current.name !== name || current[side]) return false
    if (side === "result") {
      if (!current.declared) return false
      this.pending--
    }
    current[side] = signature
    return !current.end || !current.result || current.end === current.result
  }

  private project(hash: Hash, value: unknown, live: boolean) {
    if (!record(value)) return false
    const { role, content } = value
    if (role === "toolResult") {
      const row = result.safeParse(value).data
      if (!row) return false
      const signature = resultDigest(row.toolName, row.isError, row)
      if (!signature || (live && !this.output(row.toolCallId, row.toolName, signature, "result")))
        return false
      hash.update(JSON.stringify([role, row.toolCallId, row.toolName, signature, row.timestamp]))
      return true
    }
    if ((role !== "assistant" && role !== "user") || (live && this.pending)) return false
    hash.update(role)
    if (typeof content === "string") return true
    if (!Array.isArray(content)) return false
    for (const block of content) {
      if (!record(block)) return false
      if (block.type === "text" || (role === "assistant" && block.type === "thinking")) continue
      if (
        role !== "assistant" ||
        !visible(value) ||
        "attachments" in value ||
        "images" in value ||
        "files" in value
      )
        return false
      const item = call.safeParse(block).data
      if (!item) return false
      const args = argumentsOf(this.mode, item.name, item.arguments)
      if (!args || !matchesPartial(item.partialArgs, args)) return false
      if (live && !this.input(item.id, item.name, args, "declared")) return false
      // 원문 표기를 보존한다. 파싱한 인자를 다시 직렬화하면 공백과 이스케이프 차이가 사라진다.
      hash.update(JSON.stringify([item.id, item.name, item.streamIndex, item.partialArgs.length]))
      hash.update(item.partialArgs, "utf16le")
    }
    return true
  }

  event(frame: Frame): void {
    if (frame.type === "message_end") {
      if (
        (visible(frame) || !toolMessage(frame.message)) &&
        this.project(this.hash, frame.message, true)
      )
        return
    } else if (frame.type === "tool_execution_start") {
      const event = start.safeParse(frame).data
      const args = event && argumentsOf(this.mode, event.toolName, event.args)
      if (event && args && this.input(event.toolCallId, event.toolName, args, "started")) return
    } else if (frame.type === "tool_execution_end") {
      const event = end.safeParse(frame).data
      const signature =
        event &&
        (!event.result.isError || event.isError) &&
        resultDigest(event.toolName, event.isError, event.result)
      if (event && signature && this.output(event.toolCallId, event.toolName, signature, "end"))
        return
    } else return
    this.failed = true
    throw new RpcError("unsupported")
  }

  reader() {
    const hash = createHash("sha256")
    let valid = true
    return {
      message: (value: unknown) => {
        valid &&= this.project(hash, value, false)
      },
      complete: () => {
        if (!valid || this.failed || this.pending) return false
        valid = false
        for (const call of this.calls.values()) if (!call.result || !call.end) return false
        return hash.digest().equals(this.hash.copy().digest())
      },
    }
  }
}
