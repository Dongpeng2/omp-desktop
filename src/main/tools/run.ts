import { randomUUID } from "node:crypto"
import type { ErrorCode } from "../../shared/ipc"
import type { ApprovalMode } from "../../shared/runtime"
import type { ToolAnswer, ToolCall, ToolRequest } from "../../shared/tools"
import { DesktopError } from "../ipc"
import { type Frame, type Rpc, RpcError } from "../omp/rpc"
import { ToolEvidence } from "./evidence"
import { type Host, Refused } from "./grants"
import { Interactions } from "./interactions"
import type { ToolMode } from "./registry"

type FileRequest = Extract<ToolRequest, { kind: "write" | "read" }>
export type Effect = {
  call: ToolCall
  check: () => void
  confirm: (
    value:
      | Omit<Extract<FileRequest, { kind: "read" }>, "id">
      | Omit<Extract<FileRequest, { kind: "write" }>, "id">,
  ) => Promise<boolean>
}
type Owner = {
  check(): void
  update(): void
  notice(kind: "approval" | "question", target: string): void
  fail(): void
  reviewFile: (request: FileRequest, remember: boolean, signal: AbortSignal) => Promise<void>
  execute(host: Host, effect: Effect): Promise<string>
}

type Ticket = {
  source: string
  request: ToolRequest
  call?: ToolCall
  finish?: (answer: boolean | null) => void
  controller?: AbortController
}
function reason(error: unknown): ErrorCode {
  return error instanceof DesktopError || error instanceof RpcError ? error.code : "io"
}

export function interactive(frame: Frame) {
  return (
    frame.type === "extension_ui_request" &&
    !["notify", "setStatus", "setWidget", "setTitle"].includes(String(frame.method))
  )
}

export class ToolRun {
  readonly evidence: ToolEvidence
  private readonly holds: Interactions
  private readonly calls = new Map<string, ToolCall>()
  private readonly tickets = new Map<string, Ticket>()
  private tail = Promise.resolve()
  private closed = false
  private problem?: ErrorCode
  private remaining = 8 * 1024 * 1024
  constructor(
    mode: ApprovalMode,
    tools: ToolMode,
    private readonly rpc: Pick<Rpc, "notify" | "hostResult">,
    private readonly owner: Owner,
  ) {
    this.holds = new Interactions(mode, tools)
    this.evidence = new ToolEvidence(tools)
  }
  pending(target: string) {
    return this.tickets.has(target)
  }
  get waiting(): "question" | "approval" | undefined {
    const first = this.tickets.values().next().value
    return first ? (first.request.kind === "question" ? "question" : "approval") : undefined
  }
  view() {
    return {
      calls: [...this.calls.values()],
      requests: Array.from(this.tickets.values(), (t) => t.request),
      problem: this.problem,
    }
  }
  private issue(ticket: Ticket) {
    const { id, kind } = ticket.request
    this.tickets.set(id, ticket)
    try {
      // 알림 전달은 같은 호출 안에서 이 요청이 여전히 대기 중인지 확인한다.
      this.owner.notice(kind === "question" ? "question" : "approval", id)
    } catch (error) {
      this.tickets.delete(id)
      if (ticket.call) ticket.call.status = "running"
      throw error
    }
  }
  private revokeTicket(id: string) {
    const item = this.tickets.get(id)
    if (!item) return
    this.tickets.delete(id)
    item.controller?.abort()
    item.finish?.(null)
    if (item.call?.status === "waiting") item.call.status = "running"
  }
  private sync() {
    const pending = this.holds.pending
    const known = new Set<string>()
    for (const [id, item] of this.tickets) {
      if (item.finish) continue
      if (!pending.some((p) => p.id === item.source)) this.revokeTicket(id)
      else known.add(item.source)
    }
    for (const p of pending) {
      if (known.has(p.id)) continue
      const id = randomUUID()
      if (p.kind === "question") this.issue({ source: p.id, request: { ...p, id } })
      else {
        const call = this.calls.get(p.call.toolCallId)
        if (!call?.input) throw new DesktopError("denied")
        call.status = "waiting"
        this.issue({
          source: p.id,
          call,
          request: { kind: "permission", id, call: call.id, options: p.options },
        })
      }
    }
  }
  async answer(id: string, value: ToolAnswer) {
    this.owner.check()
    const item = this.tickets.get(id)
    if (!item || this.closed) throw new DesktopError("stale")
    if (item.finish) {
      const remember = item.request.kind === "read" && value === "Remember"
      if (!remember && value !== null && value !== "Approve" && value !== "Deny")
        throw new DesktopError("invalid")
      if (item.controller) throw new DesktopError("busy")
      let allow = value === "Approve" || remember
      if (allow) {
        const request = item.request
        if (request.kind !== "write" && request.kind !== "read") throw new DesktopError("invalid")
        const controller = new AbortController()
        item.controller = controller
        try {
          await this.owner.reviewFile(request, remember, controller.signal)
        } catch (error) {
          if (reason(error) !== "cancelled") throw error
          allow = false
        } finally {
          item.controller = undefined
        }
        if (this.tickets.get(id) !== item || controller.signal.aborted)
          throw new DesktopError("stale")
        this.owner.check()
      }
      this.tickets.delete(id)
      if (item.call) item.call.status = "running"
      item.finish(allow ? remember : null)
    } else {
      const response = this.holds.answer(item.source, value)
      this.revokeTicket(id)
      try {
        await this.rpc.notify(response)
      } catch (error) {
        this.owner.fail()
        throw error
      }
    }
    this.owner.update()
  }
  private bounded(text: string) {
    this.remaining -= Buffer.byteLength(text)
    if (this.remaining < 0) throw new DesktopError("unsupported")
    return text
  }
  private start(frame: Frame, withheld = false) {
    const name = frame.toolName as ToolCall["name"]
    if (withheld) {
      this.calls.set(String(frame.toolCallId), {
        id: randomUUID(),
        name,
        started: Date.now(),
        status: "failed",
        problem: "denied",
      })
      return
    }
    // Interactions가 시작 이름과 인자를 검사했다. 질문 원문은 기록에 넣지 않는다.
    const args = frame.args as Record<string, unknown>
    const input = name === "ask" ? undefined : this.bounded(JSON.stringify(args, null, 2))
    this.calls.set(String(frame.toolCallId), {
      id: randomUUID(),
      name,
      target: typeof args.path === "string" ? args.path : undefined,
      started: Date.now(),
      status: "running",
      input,
    })
  }
  private end(frame: Frame) {
    const call = this.calls.get(String(frame.toolCallId))
    if (!call) throw new DesktopError("conflict")
    call.ended = Date.now()
    if (call.problem || frame.isError) call.status = "failed"
    else call.status = call.name === "desk_change" && !call.applied ? "unverified" : "done"
  }
  event(frame: Frame) {
    if (this.closed) throw new DesktopError("stale")
    if (frame.type === "message_end") {
      this.evidence.event(frame)
      return
    }
    if (
      !interactive(frame) &&
      ![
        "tool_execution_start",
        "tool_execution_end",
        "host_tool_call",
        "host_tool_cancel",
      ].includes(String(frame.type))
    )
      return
    let host: Host | undefined
    let withheld: Refused | undefined
    try {
      host = this.holds.receive(frame)
    } catch (error) {
      if (error instanceof Refused) withheld = error
      else {
        if (!interactive(frame) || frame.method === "cancel" || reason(error) === "stale")
          throw error
        this.problem = reason(error)
        this.sync()
        void this.rpc
          .notify({ type: "extension_ui_response", id: frame.id, cancelled: true })
          .catch(() => this.owner.fail())
        this.owner.update()
        return
      }
    }
    this.evidence.event(frame)
    if (frame.type === "tool_execution_start") this.start(frame, !!withheld)
    if (frame.type === "tool_execution_end") this.end(frame)
    if (frame.type === "host_tool_cancel")
      for (const [id, item] of this.tickets)
        if (item.source === frame.targetId) this.revokeTicket(id)
    this.sync()
    if (withheld?.hostId) {
      const refusal = withheld,
        id = withheld.hostId
      this.tail = this.tail
        .then(async () => {
          if (!this.holds.pendingRefusal(refusal)) return
          this.owner.check()
          await this.rpc.hostResult(id, "Action not confirmed: denied", true)
        })
        .catch(() => this.owner.fail())
    } else if (host) {
      const pair = host
      this.tail = this.tail.then(() => this.perform(pair)).catch(() => this.owner.fail())
    }
    this.owner.update()
  }
  private async perform(host: Host) {
    const call = this.calls.get(host.toolCallId)
    if (!call) throw new DesktopError("conflict")
    const check = () => {
      this.holds.check(host)
      this.owner.check()
    }
    const confirm: Effect["confirm"] = (value) => {
      check()
      const id = randomUUID()
      call.status = "waiting"
      return new Promise<boolean>((resolve, reject) => {
        this.issue({
          request: { ...value, id },
          source: host.id,
          call,
          finish: (choice) =>
            choice === null ? reject(new DesktopError("denied")) : resolve(choice),
        })
        this.owner.update()
      })
    }
    let text: string
    try {
      check()
      text = await this.owner.execute(host, { call, check, confirm })
      check()
      call.output = this.bounded(text)
    } catch (error) {
      call.problem = reason(error)
      try {
        check()
      } catch {
        return
      }
      await this.rpc.hostResult(host.id, `Action not confirmed: ${call.problem}`, true)
      return
    }
    await this.rpc.hostResult(host.id, text, false)
  }
  revoke() {
    this.closed = true
    this.holds.close()
    for (const id of this.tickets.keys()) this.revokeTicket(id)
    for (const call of this.calls.values())
      if (!call.ended) {
        call.ended = Date.now()
        call.status = call.applied
          ? "done"
          : call.name === "desk_change"
            ? "unverified"
            : "cancelled"
      }
  }
  drain() {
    return this.tail
  }
}
