import { randomUUID } from "node:crypto"
import type {
  ChatPhase,
  ChatState,
  ChatUpdate,
  ModelChoice,
  Options,
  Send,
  SessionKey,
} from "../shared/chat"
import type { ErrorCode } from "../shared/ipc"
import type { ApprovalMode } from "../shared/runtime"
import type { Session } from "../shared/session"
import { DesktopError } from "./ipc"
import { checkChat, checkInput, chooseModel, options, prepareChat } from "./omp/chat-options"
import { watchChat } from "./omp/chat-policy"
import type { Original, SessionSource } from "./omp/original"
import { type Frame, RpcError } from "./omp/rpc"
import { anchor, persisted } from "./omp/transcript"
import { Turn } from "./omp/turn"
import type { Requests } from "./requests"
import type { Runtime } from "./runtime"

type Transport = Awaited<ReturnType<Runtime["startSession"]>> & {
  original: Original
  source: SessionSource
}
type Owner = {
  cwd: string
  mode: ApprovalMode
  check(): void
  canSend(): void
  sameRoot(): Promise<void>
  publish(update: ChatUpdate): void
  displayed(): boolean
}
type Run = { id: string; mark: string; turn: Turn; stopWatch: () => void }

function code(error: unknown): ErrorCode {
  return error instanceof DesktopError || error instanceof RpcError ? error.code : "io"
}

// All control requests for a single generation share this sequence. Model output and
// unrelated sessions never wait for a running prompt to finish.
export class Chat {
  private phase: ChatPhase = "idle"
  private active?: Run
  private selected?: Options
  private warning?: ErrorCode
  private seq = 0
  private queued = 0
  private tail = Promise.resolve()
  private stopping = false
  private unsafe = false
  private closed = false
  private timer?: ReturnType<typeof setTimeout>
  private prefix = 0
  private wake?: () => void

  constructor(
    readonly key: SessionKey,
    private link: Transport,
    private requests: Requests,
    private owner: Owner,
  ) {}

  get running() {
    return !!this.active
  }
  get busy() {
    return this.running || this.queued !== 0
  }
  get status(): Session["state"] {
    return this.phase === "starting" || this.phase === "stopping" ? "running" : this.phase
  }
  private serialize<T>(action: () => Promise<T>) {
    this.queued++
    const run = this.tail.then(() => {
      if (this.closed) throw new DesktopError("disconnected")
      return action()
    })
    const release = () => {
      this.queued--
    }
    this.tail = run.then(release, release)
    return run
  }
  private state(): ChatState {
    const turn = this.active?.turn
    return {
      ...this.key,
      seq: this.seq,
      phase: this.phase,
      runId: this.active?.id,
      queue: turn?.queue ?? [],
      held: this.requests.held(this.key),
      messages: turn?.messages ?? [],
      stream: turn?.stream,
      warning: this.warning,
    }
  }
  private update(summary = false) {
    clearTimeout(this.timer)
    this.timer = undefined
    this.seq++
    this.prefix = this.active?.turn.stream?.length ?? 0
    if (this.owner.displayed()) this.owner.publish({ type: "state", chat: this.state() })
    if (summary)
      this.owner.publish({ type: "summary", ...this.key, seq: this.seq, state: this.status })
  }
  private model() {
    if (!this.selected?.confirmed) throw new DesktopError("conflict")
    return this.selected
  }
  private check() {
    if (this.closed) throw new DesktopError("disconnected")
    if (this.unsafe || !this.link.chat) throw new DesktopError(this.warning ?? "profile")
    this.owner.check()
    this.link.chat.check()
  }
  usageModels() {
    this.check()
    if (!this.selected) throw new DesktopError("busy")
    return this.selected.models
  }

  private guard() {
    this.owner.canSend()
    this.check()
    if (this.phase === "unknown" || this.stopping) throw new DesktopError("busy")
  }
  async reopen(interrupted: string[]) {
    for (const id of interrupted) {
      // After process loss no event sequence survives to prove consumption. Never clear by body equality.
      await this.link.source.verify(this.link.original)
      this.requests.finish(this.key, id, "unknown", [])
    }
    if (this.requests.held(this.key).some((item) => item.reason === "unknown"))
      this.phase = "unknown"
  }
  view() {
    return this.serialize(async () => {
      if (!this.running && !this.unsafe && !this.selected) {
        try {
          this.check()
          await prepareChat(this.link.rpc)
          const choice = await options(this.link.rpc, this.link.chat?.initial)
          this.check()
          this.selected = choice
          this.warning = undefined
        } catch (e) {
          this.warning = code(e)
        }
      }
      if (this.timer) this.update()
      return { chat: this.state(), options: this.selected }
    })
  }
  choose(model: ModelChoice, thinking?: string) {
    if (this.busy) throw new DesktopError("busy")
    return this.serialize(async () => {
      this.guard()
      if (!this.selected) throw new DesktopError("conflict")
      try {
        const choice = await chooseModel(this.link.rpc, model, thinking)
        this.guard()
        this.selected = choice
        return choice
      } catch (error) {
        if (code(error) === "disconnected") await this.link.rpc.terminate()
        throw error
      }
    })
  }
  send(request: Send) {
    checkInput(request.body)
    return this.serialize(async () => {
      this.guard()
      const { kind, body, revision } = request
      const old = this.active
      if (
        kind === "prompt" ? old || request.runId : !old || request.runId !== old.id || old.turn.done
      )
        throw new DesktopError("busy")
      const { model, thinking } = this.model()
      if (
        model.id !== request.model.id ||
        model.provider !== request.model.provider ||
        thinking !== request.thinking ||
        request.mode !== this.owner.mode
      )
        throw new DesktopError("stale")
      if (!old) await this.owner.sameRoot()
      await this.link.source.verify(this.link.original)
      const mark = old?.mark ?? (await anchor(this.link.original, this.owner.cwd, this.link.agent))
      const queued = await checkChat(this.link.rpc, model, thinking, !!old)
      if (old && (!old.turn.matches(queued) || old.turn.done)) throw new DesktopError("stale")
      this.guard()
      const id = randomUUID(),
        runId = old?.id ?? randomUUID()
      const turn = old?.turn ?? new Turn()
      const stopWatch =
        old?.stopWatch ??
        watchChat(
          this.link.chat?.paths ?? [],
          () => this.check(),
          () => this.block("profile"),
        )
      try {
        this.guard()
        this.requests.prepare(this.key, { id, runId, kind, body, revision, anchor: mark })
      } catch (error) {
        if (!old) stopWatch()
        throw error
      }
      if (!old) {
        this.active = { id: runId, turn, mark, stopWatch }
        this.phase = "starting"
        this.update(true)
      }
      try {
        turn.register(id, kind, body)
        await this.link.rpc.request(
          "prompt",
          { message: body, ...(old ? { streamingBehavior: kind } : {}) },
          id,
        )
      } catch (error) {
        if (!this.closed) {
          if (error instanceof RpcError && ["busy", "io", "invalid"].includes(error.code)) {
            turn.reject(id)
            this.requests.hold(this.key, id, "rejected")
            if (!old) this.finish("error", [])
            else this.update()
          } else this.uncertain()
        }
        throw error
      }
      if (this.closed) throw new DesktopError("disconnected")
      const draft = this.requests.ack(this.key, id)
      this.phase = this.stopping ? "stopping" : "running"
      this.update(true)
      return { draft, runId }
    })
  }
  private finish(state: "completed" | "aborted" | "error" | "unknown", verified: string[]) {
    const run = this.active
    if (!run) return
    run.stopWatch()
    this.requests.finish(this.key, run.id, state, verified)
    this.active = undefined
    this.stopping = false
    this.phase = this.requests.held(this.key).some((item) => item.reason === "unknown")
      ? "unknown"
      : state
    this.update(true)
  }
  private uncertain() {
    this.unsafe = true
    this.warning = "disconnected"
    this.finish("unknown", [])
    void this.link.rpc.terminate()
  }
  disconnect() {
    this.closed = true
    clearTimeout(this.timer)
    this.wake?.()
    if (this.active) {
      this.warning = "disconnected"
      this.finish("unknown", [])
    }
  }
  private async settle(run: Run) {
    if (this.active !== run || !run.turn.done) return
    const { model, thinking } = this.model()
    try {
      await checkChat(this.link.rpc, model, thinking, false)
      const ids = await persisted(
        this.link.original,
        this.owner.cwd,
        this.link.agent,
        run.mark,
        run.turn.consumed,
      )
      if (this.active !== run) return
      this.finish(run.turn.outcome, ids)
    } catch (error) {
      if (code(error) === "busy") return
      throw error
    }
  }
  private block(reason: ErrorCode) {
    if (this.unsafe || this.closed) return
    this.unsafe = true
    this.warning = reason
    this.update()
    void this.serialize(async () => {
      await this.reclaimQueue()
      // A config change can't change the pinned, no-tools turn already in flight.
      // Stop on a provider/model mismatch, never dispatch queued input on either path.
      if (reason !== "profile" && this.active && !this.active.turn.done)
        await this.abort(this.active)
    }).catch(() => {
      if (!this.closed) this.uncertain()
    })
  }
  event(frame: Frame) {
    const run = this.active
    if (!run || this.closed) return
    const { turn } = run
    const message = frame.message
    if (
      frame.type === "model_change" ||
      frame.type === "model_changed" ||
      frame.type === "tool_execution_start"
    )
      this.block("conflict")
    if (
      message &&
      typeof message === "object" &&
      "role" in message &&
      message.role === "assistant"
    ) {
      const selected = this.model().model
      if (
        ("provider" in message && message.provider !== selected.provider) ||
        ("model" in message && message.model !== selected.id)
      )
        this.block("conflict")
    }
    turn.event(frame)
    this.wake?.()
    if (frame.type === "message_update") {
      if (!this.timer && turn.stream && this.owner.displayed()) {
        this.timer = setTimeout(() => {
          this.timer = undefined
          if (this.active !== run || this.closed || !this.owner.displayed()) return
          const value = turn.stream ?? ""
          const delta = value.slice(this.prefix)
          if (!delta) return
          this.prefix = value.length
          this.owner.publish({ type: "delta", ...this.key, runId: run.id, seq: ++this.seq, delta })
        }, 24)
      }
    } else if (
      ["message_start", "message_end", "queue_update", "prompt_result"].includes(String(frame.type))
    )
      this.update()
    if (turn.done && (frame.type === "prompt_result" || frame.type === "session_settled")) {
      void this.serialize(() => this.settle(run)).catch(() => {
        if (!this.closed) this.uncertain()
      })
    }
  }
  private async waitFor(done: () => boolean) {
    if (done()) return
    const changed = Promise.withResolvers<void>()
    this.wake = () => {
      if (this.closed || done()) changed.resolve()
    }
    const timer = setTimeout(() => changed.reject(new DesktopError("timeout")), 10000)
    try {
      await changed.promise
    } finally {
      clearTimeout(timer)
      this.wake = undefined
    }
    if (this.closed) throw new DesktopError("disconnected")
  }
  private async verifyQueue(turn: Turn) {
    const state = await this.link.rpc.request("get_state")
    if (
      !state ||
      typeof state !== "object" ||
      !("queuedMessages" in state) ||
      !turn.matches(state.queuedMessages)
    )
      throw new DesktopError("conflict")
  }
  private async removeOne(run: Run, id: string, reason: "removed" | "returned") {
    const { turn } = run
    await this.verifyQueue(turn)
    const result = await this.link.rpc.request("remove_queued_message", turn.removing(id))
    if (!turn.removed(id, result)) throw new DesktopError("stale")
    await this.waitFor(() => turn.result(id) !== undefined)
    if (turn.result(id) !== "aborted") throw new DesktopError("conflict")
    await this.verifyQueue(turn)
    this.requests.hold(this.key, id, reason)
    this.update()
  }
  remove(runId: string, id: string) {
    return this.serialize(async () => {
      const run = this.active
      if (!run || run.id !== runId || this.stopping) throw new DesktopError("stale")
      try {
        await this.removeOne(run, id, "removed")
      } catch (error) {
        if (code(error) !== "stale") this.uncertain()
        throw error
      }
      return this.state()
    })
  }
  private async reclaimQueue() {
    let count = 0
    while (this.active) {
      const item = this.active.turn.queue.find((item) => item.removable)
      if (!item) break
      await this.removeOne(this.active, item.id, "returned")
      count++
    }
    return count
  }
  reclaim() {
    return this.serialize(async () => {
      try {
        return await this.reclaimQueue()
      } catch (error) {
        this.uncertain()
        throw error
      }
    })
  }
  private async abort(run: Run) {
    if (this.active !== run || run.turn.done) return
    this.phase = "stopping"
    this.update(true)
    run.turn.stopping()
    const result = await this.link.rpc.request("abort_and_restore_queue")
    const ids = run.turn.restored(result)
    await this.waitFor(() => run.turn.done)
    for (const id of ids) this.requests.hold(this.key, id, "returned")
    await this.settle(run)
  }
  stop(runId?: string) {
    if (this.stopping) throw new DesktopError("busy")
    const run = this.active
    if (!run || (runId && run.id !== runId)) throw new DesktopError("stale")
    this.stopping = true
    return this.serialize(async () => {
      try {
        await this.abort(run)
      } catch (error) {
        if (!this.closed) this.uncertain()
        throw error
      }
    }).then(async () => {
      // 중단 응답보다 늦게 온 prompt_result가 등록한 정산까지 끝나야 연결을 해제할 수 있다.
      await this.tail
      return this.state()
    })
  }
  resolve(id: string, action: "take" | "discard", revision: number, confirm: () => Promise<void>) {
    return this.serialize(async () => {
      if (this.running) throw new DesktopError("busy")
      this.owner.check()
      if (action === "discard") await confirm()
      this.owner.check()
      const draft = this.requests.resolve(this.key, id, action, revision)
      if (
        this.phase === "unknown" &&
        !this.requests.held(this.key).some((item) => item.reason === "unknown")
      )
        this.phase = "idle"
      this.update(true)
      return { draft, chat: this.state() }
    })
  }
}
