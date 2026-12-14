import { createHash } from "node:crypto"
import { z } from "zod"
import type { Question } from "../../shared/question"
import type { ApprovalMode } from "../../shared/runtime"
import { DesktopError } from "../ipc"
import type { Frame } from "../omp/rpc"
import type { Started } from "./approval"
import { shareable } from "./disclosure"
import { Grants, type Host } from "./grants"
import { Prompts } from "./prompts"
import { hostInput, type ToolMode } from "./registry"

export type Interaction =
  | { kind: "question"; id: string; question: Question }
  | { kind: "permission"; id: string; call: Started; options: string[] }

const limit = 256
const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{C}\p{Default_Ignorable_Code_Point}]+$/u)
const started = z.strictObject({
  type: z.literal("tool_execution_start"),
  toolCallId: identifier,
  toolName: z.string(),
  args: z.custom<Started["args"]>(
    (value) => !!value && typeof value === "object" && !Array.isArray(value),
  ),
})

const askArgs = z.strictObject({ html: z.string().max(65536) })
const cancelled = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("extension_ui_request"),
    method: z.literal("cancel"),
    id: identifier,
    targetId: identifier,
  }),
  z.strictObject({ type: z.literal("host_tool_cancel"), id: identifier, targetId: identifier }),
])
const ended = z.strictObject({
  type: z.literal("tool_execution_end"),
  toolCallId: identifier,
  toolName: z.string(),
  result: z.unknown().optional(),
  isError: z.boolean().optional(),
})

// Grants가 모든 도구의 스키마와 모드를 검사한다. 파일 인자는 보관 전에 공개 가능해야 한다.
function disclose(toolName: unknown, args: unknown) {
  if (toolName !== "desk_read" && toolName !== "desk_change") return
  const input = hostInput.safeParse({ toolName, args }).data
  if (!input) throw new DesktopError("invalid")
  if (input.toolName === "desk_read") shareable(input.args.path, "")
  if (input.toolName === "desk_change") shareable(input.args.path, input.args.text ?? "")
}

export class Interactions {
  private grants: Grants | undefined
  private readonly prompts = new Prompts()
  private readonly open = new Map<string, Interaction>()
  private readonly requests = new Map<string, "ui" | "host" | "cancel">()
  private readonly names = new Map<string, string | null>()
  private readonly asks = new Map<string, { call?: string; form?: string }>()

  constructor(mode: ApprovalMode, toolMode: ToolMode) {
    this.grants = new Grants(mode, toolMode)
  }

  get pending(): Interaction[] {
    return structuredClone([...this.open.values()])
  }

  // F에는 호출 ID가 없다. 표시 순서로 추측하거나 원문을 보관하지 않는다.
  private ask(html: string, side: "form" | "call", id: string) {
    const digest = createHash("sha256").update(html, "utf16le").digest("hex")
    const pair = this.asks.get(digest) ?? {}
    const previous = pair[side]
    if (previous && (pair.call || this.open.has(previous))) {
      if (pair.form) this.cancel(pair.form)
      if (side === "form") this.prompts.cancel(id)
      throw new DesktopError("denied")
    }
    pair[side] = id
    this.asks.set(digest, pair)
  }

  private cancel(id: string) {
    this.open.delete(id)
    this.prompts.cancel(id)
    this.grants?.cancel(id)
  }

  private capacity(size: number) {
    if (size < limit) return
    this.close()
    throw new DesktopError("stale")
  }

  private hosted(toolCallId: string, toolName: string, args: unknown) {
    const current = this.names.get(toolCallId)
    if (current === "ask" || current === null) throw new DesktopError("stale")
    if (!current) this.capacity(this.names.size)
    disclose(toolName, args)
  }

  receive(frame: Frame): Host | undefined {
    if (!this.grants) throw new DesktopError("stale")
    if (frame.type === "tool_execution_start") {
      const parsed = started.safeParse(frame)
      if (!parsed.success) throw new DesktopError("invalid")
      const { toolCallId, toolName, args } = parsed.data
      if (toolName === "ask") {
        if (this.names.has(toolCallId)) throw new DesktopError("stale")
        this.capacity(this.names.size)
        const input = askArgs.safeParse(args).data
        if (!input) throw new DesktopError("invalid")
        this.ask(input.html, "call", toolCallId)
        this.names.set(toolCallId, toolName)
        return undefined
      }
      this.hosted(toolCallId, toolName, args)
      const host = this.grants.start({ toolCallId, toolName, args })
      this.names.set(toolCallId, toolName)
      return host
    }
    if (frame.type === "tool_execution_end") {
      const parsed = ended.safeParse(frame)
      if (!parsed.success) throw new DesktopError("invalid")
      const { toolCallId, toolName } = parsed.data
      if (this.names.get(toolCallId) !== toolName) throw new DesktopError("stale")
      if (toolName === "ask") {
        for (const [digest, pair] of this.asks) {
          if (pair.call !== toolCallId) continue
          if (pair.form) this.cancel(pair.form)
          this.asks.delete(digest)
          break
        }
      } else {
        this.grants.end(toolCallId)
        for (const item of this.open.values()) {
          if (item.kind === "permission" && item.call.toolCallId === toolCallId)
            this.open.delete(item.id)
        }
      }
      this.names.set(toolCallId, null)
      return undefined
    }

    const { id } = frame
    if (typeof id !== "string") throw new DesktopError("invalid")
    if (this.requests.has(id)) this.cancel(id)
    else this.capacity(this.requests.size)
    this.prompts.reserve(id)
    if (
      frame.type === "host_tool_cancel" ||
      (frame.type === "extension_ui_request" && frame.method === "cancel")
    ) {
      this.requests.set(id, "cancel")
      const request = cancelled.safeParse(frame).data
      if (!request) throw new DesktopError("invalid")
      const kind = request.type === "host_tool_cancel" ? "host" : "ui"
      if (this.requests.get(request.targetId) !== kind) throw new DesktopError("stale")
      this.cancel(request.targetId)
      return undefined
    }
    if (frame.type === "host_tool_call") {
      this.requests.set(id, "host")
      const toolCallId = identifier.safeParse(frame.toolCallId).data
      if (!toolCallId || typeof frame.toolName !== "string") throw new DesktopError("invalid")
      this.hosted(toolCallId, frame.toolName, frame.arguments)
      const host = this.grants.host(frame)
      this.names.set(toolCallId, frame.toolName)
      return host
    }
    this.requests.set(id, "ui")
    if (frame.type !== "extension_ui_request") throw new DesktopError("unsupported")
    if (frame.method === "select") {
      // Grants.request가 제목과 선택지 전문을 대조한 뒤에만 표시한다.
      const call = this.grants.request(frame)
      const options = (frame.options as string[]).slice()
      this.open.set(id, { kind: "permission", id, call, options })
    } else {
      const prompt = this.prompts.open(frame)
      this.ask(frame.html as string, "form", id)
      this.open.set(id, { kind: "question", ...prompt })
    }
    return undefined
  }

  answer(id: string, value: unknown): Frame {
    if (!this.grants) throw new DesktopError("stale")
    let response: Frame
    if (this.open.get(id)?.kind === "permission") {
      const choice = value === null ? "Deny" : value
      if (choice !== "Approve" && choice !== "Deny") throw new DesktopError("invalid")
      this.grants.decide(id, choice === "Approve")
      response = { type: "extension_ui_response", id, value: choice }
    } else {
      response = this.prompts.answer(id, value)
    }
    this.open.delete(id)
    return response
  }

  check(host: Host): void {
    if (!this.grants) throw new DesktopError("stale")
    this.grants.check(host)
  }

  close(): void {
    this.grants = undefined
    this.prompts.close()
    this.open.clear()
    this.requests.clear()
    this.names.clear()
    this.asks.clear()
  }
}
