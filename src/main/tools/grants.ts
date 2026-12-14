import { createHash, hash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import type { ApprovalMode } from "../../shared/runtime"
import { DesktopError } from "../ipc"
import { approval, preview, type Started } from "./approval"
import { shareable } from "./disclosure"
import { type HostInput, hostInput, type ToolMode } from "./registry"

export type Host = { id: string; toolCallId: string; input: HostInput }

type Denied = { inputHash: string; titleHash?: string; hostId?: string; cancelled?: boolean }

// 비공개 호출은 실행 가능한 Host나 확인할 인자를 내보내지 않는다.
export class Refused extends DesktopError {
  constructor(
    readonly callId: string,
    readonly hostId?: string,
  ) {
    super("denied")
  }
}

function titleHash(value: string) {
  return createHash("sha256").update(value, "utf16le").digest("hex")
}

function confidential(input: HostInput) {
  if (input.toolName !== "desk_read" && input.toolName !== "desk_change") return false
  try {
    shareable(input.args.path, input.toolName === "desk_change" ? (input.args.text ?? "") : "")
    return false
  } catch (error) {
    if (error instanceof DesktopError && error.code === "denied") return true
    throw error
  }
}

type Call = {
  blocked?: Denied
  start?: Started
  request?: string
  allowed?: boolean
  host?: Host
}

const id = z.string().regex(/\S/)
const hostFrame = z.strictObject({
  type: z.literal("host_tool_call"),
  id,
  toolCallId: id,
  toolName: z.string(),
  arguments: z.unknown(),
})

export class Grants {
  private readonly ended = new Set<string>()
  private readonly calls = new Map<string, Call | null>()
  private readonly interactions = new Map<string, string | undefined>()

  constructor(
    private readonly mode: ApprovalMode,
    private readonly set: ToolMode,
  ) {}

  private input(toolName: string, args: unknown): HostInput {
    const parsed = hostInput.safeParse({ toolName, args })
    if (!parsed.success) throw new DesktopError("invalid")
    if (
      (toolName === "desk_change" && this.set !== "implement") ||
      (toolName === "desk_plan" && this.set !== "plan")
    )
      throw new DesktopError("unsupported")
    return parsed.data
  }

  private pair(start: Started, host: Host): Host {
    if (start.toolName !== host.input.toolName || !isDeepStrictEqual(start.args, host.input.args))
      throw new DesktopError("denied")
    return host
  }

  private filter(call: Call, toolCallId: string, input: HostInput, side: Started | string) {
    if (!confidential(input)) {
      if (call.blocked) throw new DesktopError("conflict")
      return
    }
    const inputHash = hash("sha256", JSON.stringify(input))
    if (
      call.start ||
      call.host ||
      call.request ||
      call.blocked?.cancelled ||
      (call.blocked && call.blocked.inputHash !== inputHash)
    )
      throw new DesktopError("conflict")
    call.blocked ??= { inputHash }
    const denied = call.blocked
    if (typeof side === "string") {
      if (denied.hostId) throw new DesktopError("stale")
      denied.hostId = side
    } else {
      if (denied.titleHash) throw new DesktopError("stale")
      denied.titleHash = titleHash(
        `Allow tool: ${side.toolName}\nArguments:\n${preview(side.args)}`,
      )
    }
    this.calls.set(toolCallId, call)
    throw new Refused(toolCallId, denied.titleHash ? denied.hostId : undefined)
  }
  pendingRefusal(refusal: Refused) {
    const blocked = this.calls.get(refusal.callId)?.blocked
    return (
      !!blocked?.titleHash &&
      !blocked.cancelled &&
      !!refusal.hostId &&
      blocked.hostId === refusal.hostId &&
      this.interactions.get(refusal.hostId) === refusal.callId
    )
  }

  start(call: Started): Host | undefined {
    if (call.toolName === "ask") return undefined
    const current = this.current(call.toolCallId)
    if (current.start) throw new DesktopError("stale")
    this.filter(current, call.toolCallId, this.input(call.toolName, call.args), call)
    // 승인 제목에는 스키마 순서가 아니라 시작 프레임의 키 순서가 쓰인다.
    current.start = structuredClone(call)
    this.calls.set(call.toolCallId, current)
    return current.host && this.pair(call, current.host)
  }

  private reserve(frame: unknown): string {
    if (!frame || typeof frame !== "object" || !("id" in frame) || typeof frame.id !== "string")
      throw new DesktopError("invalid")
    if (this.interactions.has(frame.id)) throw new DesktopError("stale")
    // 거절된 U/H도 뒤늦은 시작이나 승인으로 재생할 수 없다.
    this.interactions.set(frame.id, undefined)
    return frame.id
  }

  request(frame: unknown): Started {
    const id = this.reserve(frame)
    const candidates: Started[] = []
    let signature: string | undefined
    for (const call of this.calls.values()) {
      if (
        call?.blocked?.titleHash &&
        frame &&
        typeof frame === "object" &&
        "title" in frame &&
        typeof frame.title === "string"
      ) {
        signature ??= titleHash(frame.title)
        if (signature === call.blocked.titleHash) throw new DesktopError("denied")
      }
      // U에는 호출 ID가 없다. 결정 대기 중인 같은 제목도 모호성 검사에 포함한다.
      if (call?.start && call.allowed === undefined && !call.host) candidates.push(call.start)
    }
    const match = approval(frame, candidates)
    const call = this.calls.get(match.toolCallId)
    if (!call || call.request) throw new DesktopError("stale")
    call.request = id
    this.interactions.set(id, match.toolCallId)
    return structuredClone(match)
  }

  decide(requestId: string, allow: boolean): void {
    const key = this.interactions.get(requestId)
    const call = key && this.calls.get(key)
    if (!call || call.request !== requestId || call.allowed !== undefined)
      throw new DesktopError("stale")
    call.allowed = allow
  }

  host(frame: unknown): Host | undefined {
    const id = this.reserve(frame)
    const parsed = hostFrame.safeParse(frame)
    if (!parsed.success) throw new DesktopError("invalid")
    const { toolCallId, toolName, arguments: args } = parsed.data
    const input = this.input(toolName, args)
    const call = this.current(toolCallId)
    if (call.host) throw new DesktopError("stale")
    if ((this.mode !== "yolo" || call.request) && call.allowed !== true)
      throw new DesktopError("denied")
    this.interactions.set(id, toolCallId)
    this.filter(call, toolCallId, input, id)
    call.host = { id, toolCallId, input }
    this.calls.set(toolCallId, call)
    return call.start && this.pair(call.start, call.host)
  }

  private current(toolCallId: string): Call {
    const call = this.calls.get(toolCallId)
    if (call === null || this.ended.has(toolCallId)) throw new DesktopError("stale")
    return call ?? {}
  }

  cancel(targetId: string): void {
    const key = this.interactions.get(targetId)
    if (!key) return
    const call = this.calls.get(key)
    if (call?.blocked) call.blocked.cancelled = true
    else if (call) this.calls.set(key, null)
  }

  end(toolCallId: string, failed?: boolean): void {
    const blocked = this.calls.get(toolCallId)?.blocked
    if (blocked && (!blocked.titleHash || !failed)) throw new DesktopError("conflict")
    if (!this.calls.delete(toolCallId)) throw new DesktopError("stale")
    this.ended.add(toolCallId)
  }

  check(host: Host): void {
    const call = this.calls.get(host.toolCallId)
    if (
      !call?.start ||
      call.host !== host ||
      call.request === host.id ||
      this.interactions.get(host.id) !== host.toolCallId
    )
      throw new DesktopError("stale")
    this.pair(call.start, host)
  }
}
