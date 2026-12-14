import type { Delivery, Finish, Waiting } from "../../shared/chat"
import type { Message } from "../../shared/session"
import { messageOf, visible } from "./history"
import { type Frame, RpcError } from "./rpc"

type Input = { id: string; kind: Delivery; body: string }

function check(condition: unknown): asserts condition {
  if (!condition) throw new RpcError("disconnected")
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function publicText(message: unknown, index: number) {
  if (
    !object(message) ||
    message.role !== "assistant" ||
    message.stopReason === "error" ||
    !visible(message)
  )
    return false
  const block = Array.isArray(message.content) && message.content[index]
  return object(block) && block.type === "text" && visible(block)
}

function userSteering(message: unknown) {
  check(object(message))
  const { steering, content } = message
  check(steering === undefined || typeof steering === "boolean")
  if (Array.isArray(content))
    check(content.every((block) => object(block) && visible(block) && block.type === "text"))
  return steering === true
}

function intact(value: unknown): value is Record<string, unknown> {
  return (
    object(value) &&
    (value.truncated ?? false) === false &&
    (value.imagesDropped ?? false) === false
  )
}

function restoredText(value: unknown) {
  if (!intact(value)) return
  const { text, richText } = value
  if (
    richText !== undefined &&
    (!Array.isArray(richText) || richText.length !== 1 || richText[0] !== text)
  )
    return
  return text
}

function same(items: Input[], steering: unknown[], followUp: unknown[], restored = false) {
  let s = 0,
    f = 0
  for (const item of items) {
    const body = item.kind === "steer" ? steering[s++] : followUp[f++]
    if (item.body !== (restored ? restoredText(body) : body)) return false
  }
  return s === steering.length && f === followUp.length
}

export class Turn {
  private readonly inputs = new Map<string, Input>()
  private readonly results = new Map<string, Finish>()
  private readonly ended: Message[] = []
  private readonly messageIds = new Set<string>()
  private active?: {
    id: string
    role?: Message["role"]
    text?: string
    input?: Input
    steering: boolean
  }
  private readonly pending = new Set<Input>()
  private readonly applied: Input[] = []
  private waiting: Input[] = []
  private stop?: { items: Input[]; withoutLive?: Input[]; confirmed: boolean }
  private readonly live = new Set<Input>()
  private removal?: { item: Input; index?: number; confirmed: boolean }

  register(id: string, kind: Delivery, body: string) {
    if (this.stop || this.removal) throw new RpcError("busy")
    check(!this.inputs.has(id))
    const input = { id, kind, body }
    this.inputs.set(id, input)
    this.pending.add(input)
  }

  reject(id: string) {
    const input = this.inputs.get(id)
    check(input && !this.results.has(id) && this.pending.delete(input))
    this.results.set(id, "error")
  }

  matches(raw: unknown) {
    return (
      object(raw) &&
      raw.liveSteered === this.live.size &&
      Array.isArray(raw.steering) &&
      Array.isArray(raw.followUp) &&
      same(this.waiting, raw.steering, raw.followUp)
    )
  }

  get queue(): Waiting[] {
    const seen = { steer: new Set<string>(), followUp: new Set<string>() }
    const queue = this.waiting.map((item) => {
      const { id, kind, body } = item
      check(kind !== "prompt")
      const taken = this.live.has(item) || this.active?.input === item
      const removable = !this.stop && !this.removal && !taken && !seen[kind].has(body)
      if (!taken) seen[kind].add(body)
      return { id, kind, body, removable }
    })
    if (this.removal?.index !== undefined) {
      const { id, kind, body } = this.removal.item
      check(kind !== "prompt")
      queue.splice(this.removal.index, 0, { id, kind, body, removable: false })
    }
    return queue
  }

  removing(id: string): { queue: "steering" | "followUp"; message: string } {
    const item = this.inputs.get(id)
    if (!item || !this.queue.some((row) => row.id === id && row.removable))
      throw new RpcError("stale")
    this.removal = { item, confirmed: false }
    return { queue: item.kind === "steer" ? "steering" : "followUp", message: item.body }
  }

  removed(id: string, response: unknown) {
    const request = this.removal
    check(
      request &&
        request.item.id === id &&
        object(response) &&
        typeof response.removed === "boolean",
    )
    check(response.removed === (request.index !== undefined))
    if (response.removed) {
      request.confirmed = true
      this.finishRemoval()
    } else this.removal = undefined
    return response.removed
  }

  private finishRemoval() {
    if (!this.removal?.confirmed) return
    const status = this.result(this.removal.item.id)
    if (status === undefined) return
    check(status === "aborted")
    this.removal = undefined
  }

  stopping() {
    if (this.removal || this.stop) throw new RpcError("busy")
    this.stop = { items: this.waiting, confirmed: false }
  }

  restored(response: unknown) {
    check(this.stop && !this.stop.confirmed && !this.waiting.length && intact(response))
    const { steering, followUp } = response
    check(Array.isArray(steering) && Array.isArray(followUp))
    let { items } = this.stop
    if (!same(items, steering, followUp, true)) {
      const { withoutLive } = this.stop
      check(withoutLive && same(withoutLive, steering, followUp, true))
      this.stop.items = items = withoutLive
    }
    const ids = items.map(({ id }) => {
      check(!this.results.has(id) || this.result(id) === "aborted")
      return id
    })
    // 시작 신호만 있고 OMP가 그대로 반환한 입력은 메시지로 표시하지 않는다.
    if (this.active?.input && items.includes(this.active.input)) this.active = undefined
    this.stop.confirmed = true
    return ids
  }

  private updateQueue({ steering, followUp, liveSteered }: Frame) {
    check(
      Array.isArray(steering) &&
        Array.isArray(followUp) &&
        typeof liveSteered === "number" &&
        Number.isSafeInteger(liveSteered) &&
        liveSteered >= 0 &&
        liveSteered <= steering.length,
    )
    const change = steering.length + followUp.length - this.waiting.length
    if (this.stop && this.waiting.length && !steering.length && !followUp.length) {
      // liveSteered와 message_start는 소비 확정이 아니다.
      if (this.live.size)
        this.stop.withoutLive = this.stop.items.filter((item) => !this.live.has(item))
      this.waiting = []
    } else if (this.stop && this.live.size && !liveSteered && change === -this.live.size) {
      // 중단 시 OMP는 미기록 지시를 먼저 뺀 뒤 나머지 대기를 비울 수 있다.
      this.stop.withoutLive = this.stop.items.filter((item) => !this.live.has(item))
      this.waiting = this.waiting.filter((item) => !this.live.has(item))
    } else if (change === 1) {
      for (const next of this.pending) {
        if (next.kind === "prompt") continue
        this.pending.delete(next)
        this.waiting.push(next)
        break
      }
    } else if (change === -1) {
      const input = this.active?.input
      let index = input ? this.waiting.indexOf(input) : -1
      if (index < 0) {
        check(this.removal && this.removal.index === undefined && !this.live.has(this.removal.item))
        index = this.waiting.indexOf(this.removal.item)
        check(index >= 0)
        this.removal.index = index
      }
      this.waiting.splice(index, 1)
    }
    check(same(this.waiting, steering, followUp))
    this.live.clear()
    for (const item of this.waiting) {
      if (this.live.size === liveSteered) break
      if (item.kind === "steer") this.live.add(item)
    }
  }

  private starting(body: string, steering: boolean) {
    check(!this.stop || this.stop.items === this.waiting)
    const kind = steering ? "steer" : "followUp"
    const pending = this.pending.values().next().value
    // 유휴 경합으로 바로 시작된 steer도 일반 user로 오며 큐에 들어가지 않는다.
    const direct = pending?.kind === "prompt" || !this.waiting.length
    const item = direct ? pending : this.waiting.find((input) => input.kind === kind)
    check(item && item.body === body && !this.results.has(item.id))
    if (direct) check(!steering && (item.kind === "prompt" || this.pending.size === 1))
    this.pending.delete(item)
    return item
  }

  event(frame: Frame) {
    const { type, id, status, messageId, message, assistantMessageEvent: update } = frame
    switch (type) {
      case "queue_update":
        this.updateQueue(frame)
        break
      case "message_start": {
        check(
          !this.active &&
            typeof messageId === "string" &&
            messageId &&
            !this.messageIds.has(messageId) &&
            object(message),
        )
        this.messageIds.add(messageId)
        const row = visible(frame) ? messageOf(message) : undefined
        const steering = row?.role === "user" && userSteering(message)
        const input = row?.role === "user" ? this.starting(row.text, steering) : undefined
        this.active = { id: messageId, role: row?.role, input, steering }
        break
      }
      case "message_update": {
        const current = this.active
        check(
          current && current.id === messageId && object(update) && typeof update.type === "string",
        )
        if (update.type !== "text_delta" || current.role !== "assistant") return
        const { delta, contentIndex, partial } = update
        check(
          typeof delta === "string" &&
            typeof contentIndex === "number" &&
            Number.isSafeInteger(contentIndex),
        )
        if (
          !visible(frame) ||
          !visible(update) ||
          !publicText(message, contentIndex) ||
          !publicText(partial, contentIndex)
        )
          return
        current.text = (current.text ?? "") + delta
        break
      }
      case "message_end": {
        check(this.active && this.active.id === messageId)
        const ended = messageOf(message)
        const { input } = this.active
        if (input) {
          check(
            visible(frame) &&
              ended?.role === "user" &&
              userSteering(message) === this.active.steering &&
              input.body === ended.text &&
              !this.waiting.includes(input),
          )
          if (this.stop && this.stop.items !== this.waiting) {
            this.stop.items = this.stop.items.filter((item) => item !== input)
            if (this.stop.withoutLive)
              this.stop.withoutLive = this.stop.withoutLive.filter((item) => item !== input)
          }
          this.applied.push(input)
        }
        if (ended && this.active.role && visible(frame)) {
          check(this.active.role === ended.role)
          this.ended.push(ended)
        }
        this.active = undefined
        break
      }
      case "prompt_result":
        check(
          typeof id === "string" &&
            this.inputs.has(id) &&
            frame.agentInvoked === true &&
            typeof frame.sessionSettled === "boolean" &&
            (status === "completed" || status === "aborted" || status === "error"),
        )
        check(!this.results.has(id) || this.result(id) === status)
        if (this.stop?.confirmed && status !== "aborted")
          check(!this.stop.items.some((item) => item.id === id))
        this.results.set(id, status)
        this.finishRemoval()
    }
  }

  get consumed() {
    return this.applied
  }
  get messages() {
    return this.ended
  }
  get stream() {
    return this.active?.text
  }
  result(id: string) {
    return this.results.get(id)
  }
  get done() {
    return (
      this.inputs.size > 0 &&
      this.inputs.size === this.results.size &&
      !this.active &&
      !this.waiting.length &&
      !this.removal &&
      this.stop?.confirmed !== false
    )
  }
  get outcome(): Finish {
    check(this.done)
    const first = this.inputs.values().next().value
    check(first)
    let outcome = this.result(first.id)
    check(outcome)
    for (const input of this.applied) {
      const status = this.result(input.id)
      if (status === "error") return status
      if (status === "aborted" && outcome !== "error") outcome = status
    }
    return outcome
  }
}
