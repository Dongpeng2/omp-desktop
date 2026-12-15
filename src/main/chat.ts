import { randomUUID } from "node:crypto"
import type {
  ChatPhase,
  ChatState,
  ChatUpdate,
  Implement,
  ModelChoice,
  Options,
  Send,
  SessionKey,
} from "../shared/chat"
import type { ErrorCode } from "../shared/ipc"
import type { ApprovalMode } from "../shared/runtime"
import type { Session } from "../shared/session"
import type { TodoPhases } from "../shared/todo"
import type { Plan, ToolAnswer, ToolRequest } from "../shared/tools"
import { DesktopError } from "./ipc"
import { settled } from "./notifications/settled"
import type { ResultAnchor } from "./notifications/store"
import { checkChat, checkInput, chooseModel, options, prepareChat } from "./omp/chat-options"
import { watchChat } from "./omp/chat-policy"
import type { JournalBoundary, Original, SessionSource } from "./omp/original"
import { type Frame, RpcError } from "./omp/rpc"
import { anchor, persisted, verifyPrompt } from "./omp/transcript"
import { Turn } from "./omp/turn"
import type { Context } from "./protection/records"
import type { Requests } from "./requests"
import type { Runtime } from "./runtime"
import type { ToolChannel } from "./tools/channel"
import type { ToolRun } from "./tools/run"
import { type ChatClient, SessionTools } from "./tools/session"

type Transport = Awaited<ReturnType<Runtime["startSession"]>> & {
  original: Original
  client: ChatClient
  channel: ToolChannel
  source: SessionSource
}
type Owner = {
  cwd: string
  mode: ApprovalMode
  check(): void
  context(): Context
  reviewFile(
    request: Extract<ToolRequest, { kind: "read" | "write" }>,
    remember: boolean,
    signal: AbortSignal,
  ): Promise<void>
  confirmPlan(text: string, todos: TodoPhases, model: string): Promise<void>
  canSend(): void
  sameRoot(): Promise<void>
  publish(update: ChatUpdate): void
  displayed(): boolean
  notice(id: string): void
}
type Run = {
  id: string
  mark: string
  turn: Turn
  approvedEdit?: Record<string, unknown>
  tools?: ToolRun
  stopWatch: () => void
}

function code(error: unknown): ErrorCode {
  return error instanceof DesktopError || error instanceof RpcError ? error.code : "io"
}

// All control requests for a single generation share this sequence. Model output and
// unrelated sessions never wait for a running prompt to finish.
export class Chat {
  private phase: ChatPhase = "idle"
  private readonly tools: SessionTools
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
  ) {
    this.tools = new SessionTools(link.rpc, link.client, owner.mode, {
      context: owner.context,
      reviewFile: owner.reviewFile,
      update: () => this.update(true),
      notice: (kind, target) => {
        const run = this.active
        this.check()
        if (!run || run.turn.done || this.stopping) throw new DesktopError("stale")
        const item = this.requests.notify(this.key, run.id, kind, target)
        if (item) this.owner.notice(item.id)
      },
      fail: () => this.uncertain(),
      check: () => {
        this.check()
        if (!this.active || this.stopping) throw new DesktopError("stale")
      },
    })
  }
  get listening() {
    return (
      !!this.active?.tools &&
      !this.unsafe &&
      !this.closed &&
      !this.stopping &&
      !this.active.turn.done
    )
  }

  pending(runId: string, target: string) {
    return this.active?.id === runId && this.active.tools?.pending(target) === true
  }
  get running() {
    return !!this.active
  }
  get busy() {
    return this.running || this.queued !== 0
  }
  get status(): Session["state"] {
    const pending = this.active?.tools?.waiting
    if (pending) return pending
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
      tools: this.tools.state(),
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
  usageOptions() {
    this.check()
    if (!this.selected) throw new DesktopError("busy")
    return this.selected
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
    this.requests.resetApproval(this.key)
    await this.tools.load()
    if (this.requests.held(this.key).some((item) => item.reason === "unknown"))
      this.phase = "unknown"
  }
  view() {
    return this.serialize(async () => {
      if (!this.running && !this.unsafe && !this.selected) {
        try {
          this.check()
          await prepareChat(this.link.client)
          const choice = await options(this.link.client, this.link.chat?.initial)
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
        this.tools.cancel()
        this.tools.forget()
        const choice = await chooseModel(this.link.client, model, thinking)
        this.guard()
        this.selected = choice
        return choice
      } catch (error) {
        if (code(error) === "disconnected") await this.link.rpc.terminate()
        throw error
      }
    })
  }
  private idlePlan() {
    if (this.busy || !this.owner.displayed() || this.tools.mode !== "plan")
      throw new DesktopError("busy")
    this.guard()
  }
  answer(runId: string, id: string, value: ToolAnswer) {
    const run = this.active
    if (!run?.tools || run.id !== runId || !this.owner.displayed()) throw new DesktopError("stale")
    return run.tools.answer(id, value)
  }
  forget() {
    this.owner.check()
    this.tools.forget()
  }
  editPlan(revision: number, proposal: Pick<Plan, "goal" | "steps"> | null) {
    this.idlePlan()
    this.tools.edit(revision, proposal)
  }
  review(revision: number) {
    this.idlePlan()
    this.model()
    return this.tools.review(revision)
  }
  cancelReview(id: string) {
    this.tools.cancel(id)
  }
  implement(input: Implement) {
    this.idlePlan()
    return this.serialize(async () => {
      this.guard()
      const { id, planRevision: revision, model, thinking, mode } = input
      const plan = this.tools.consume(id, revision)
      const chosen = this.model()
      if (
        model.id !== chosen.model.id ||
        model.provider !== chosen.model.provider ||
        thinking !== chosen.thinking ||
        mode !== this.owner.mode
      )
        throw new DesktopError("stale")
      await this.owner.confirmPlan(
        plan.text,
        this.tools.currentTodos,
        `${model.provider}/${model.id}`,
      )
      this.guard()
      if (!this.owner.displayed()) throw new DesktopError("stale")
      const requestId = randomUUID()
      const proof = this.requests.approve(
        this.key,
        { id, revision, text: plan.text, model, thinking, mode },
        requestId,
        input.revision,
      )
      try {
        const result = await this.dispatch(
          {
            ...this.key,
            kind: "prompt",
            body: plan.text,
            revision: proof.draftRevision,
            model,
            thinking,
            mode,
          },
          { proof, phases: plan.phases },
        )
        return { draft: result.draft }
      } catch (error) {
        if (!this.active && !this.closed && !this.unsafe) this.requests.resetApproval(this.key)
        return { draft: { body: plan.text, revision: proof.draftRevision }, problem: code(error) }
      }
    })
  }
  send(request: Send) {
    checkInput(request.body)
    return this.serialize(() => this.dispatch(request))
  }
  private async dispatch(
    request: Send,
    approved?: { proof: ReturnType<Requests["approve"]>; phases: TodoPhases },
  ) {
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
    const mark =
      old?.mark ??
      (await anchor(
        this.link.original,
        this.owner.cwd,
        this.link.agent,
        this.requests.boundary(this.key),
      ))
    const queued = await checkChat(this.link.client, model, thinking, !!old)
    if (old && (!old.turn.matches(queued) || old.turn.done)) throw new DesktopError("stale")
    this.guard()
    const id = approved?.proof.requestId ?? randomUUID(),
      runId = old?.id ?? randomUUID()
    const turn = old?.turn ?? new Turn()
    const mode = approved ? "implement" : this.tools.mode
    const stopWatch =
      old?.stopWatch ??
      watchChat(
        this.link.chat?.paths ?? [],
        () => this.check(),
        () => this.block("profile"),
      )
    try {
      this.guard()
      this.requests.prepare(
        this.key,
        { id, runId, kind, body, revision, anchor: mark },
        mode,
        approved?.proof,
      )
    } catch (error) {
      if (!old) stopWatch()
      throw error
    }
    const run: Run = old ?? { id: runId, turn, mark, stopWatch }
    if (!old) {
      this.active = run
      this.phase = "starting"
      this.update(true)
    }
    let prompting = false
    try {
      if (!old && mode) {
        const guard = () => {
          this.guard()
          if (this.active !== run) throw new DesktopError("stale")
        }
        if (approved) await this.tools.activate(approved.phases, guard)
        const bound = await this.tools.begin(runId, guard)
        await this.link.source.verify(this.link.original)
        await checkChat(this.link.client, model, thinking, false)
        run.approvedEdit = await verifyPrompt(
          this.link.original,
          this.owner.cwd,
          this.link.agent,
          this.requests.boundary(this.key),
          mark,
          approved?.phases,
        )
        guard()
        run.tools = bound
      }
      turn.register(id, kind, body)
      prompting = true
      await this.link.rpc.request(
        "prompt",
        { message: body, ...(old ? { streamingBehavior: kind } : {}) },
        id,
      )
      if (this.closed) throw new DesktopError("disconnected")
      const draft = this.requests.ack(this.key, id, approved?.proof)
      if (approved) this.tools.approved()
      this.phase = this.stopping ? "stopping" : "running"
      this.update(true)
      return { draft, runId }
    } catch (error) {
      if (!this.closed) {
        const rejected =
          prompting && error instanceof RpcError && ["busy", "io", "invalid"].includes(error.code)
        if ((!prompting && code(error) !== "disconnected") || rejected) {
          try {
            if (rejected) turn.reject(id)
            this.requests.hold(this.key, id, "rejected")
            if (approved) await this.tools.rollback()
            if (!old) await this.finish("error", [])
            else this.update()
          } catch (failure) {
            this.uncertain()
            throw failure
          }
        } else this.uncertain()
      }
      throw error
    }
  }
  private async finish(
    state: "completed" | "aborted" | "error" | "unknown",
    verified: string[],
    proof?: JournalBoundary,
    notice?: { anchor?: ResultAnchor },
  ) {
    const run = this.active
    if (!run) return
    run.stopWatch()
    if (this.tools.mode) await this.tools.finish(state !== "completed")
    const item = this.requests.finish(this.key, run.id, state, verified, proof, notice)
    this.active = undefined
    this.stopping = false
    this.phase = this.requests.held(this.key).some((item) => item.reason === "unknown")
      ? "unknown"
      : state
    this.update(true)
    if (item) this.owner.notice(item.id)
  }
  private uncertain() {
    this.unsafe = true
    this.warning = "disconnected"
    this.tools.revoke()
    this.update()
    void this.link.rpc.terminate()
  }
  disconnect() {
    this.closed = true
    this.tools.revoke()
    clearTimeout(this.timer)
    this.wake?.()
    if (this.active || this.queued) {
      this.warning = "disconnected"
      return this.tail.then(() => this.finish("unknown", []))
    }
  }
  private async settle(run: Run) {
    if (this.active !== run || !run.turn.done) return
    const { model, thinking } = this.model()
    try {
      await checkChat(this.link.client, model, thinking, false)
      const outcome = run.turn.outcome
      const verify = () =>
        persisted(
          this.link.original,
          this.owner.cwd,
          this.link.agent,
          run.mark,
          run.turn.consumed,
          run.tools?.evidence,
          run.approvedEdit,
        )
      let checked: Awaited<ReturnType<typeof verify>> | undefined
      const notify =
        outcome !== "aborted" &&
        !this.unsafe &&
        !this.closed &&
        (await settled(
          this.link.rpc,
          this.link.original.ompSessionId,
          () => {
            if (this.active !== run || this.closed) throw new DesktopError("stale")
            this.owner.check()
          },
          async () => {
            checked = await verify()
          },
        ))
      const { ids, proof, anchor: receipt } = checked ?? (await verify())
      if (this.active !== run || this.closed) return
      if (run.tools && (!ids.length || !proof) && outcome === "completed") {
        this.warning = "unsupported"
        await this.finish("unknown", [])
        return
      }
      const notice =
        notify && !this.unsafe && this.active === run
          ? { anchor: outcome === "completed" ? receipt : undefined }
          : undefined
      await this.finish(outcome, ids, outcome === "completed" ? proof : undefined, notice)
    } catch (error) {
      if (code(error) === "busy") return
      throw error
    }
  }
  private block(reason: ErrorCode) {
    if (this.unsafe || this.closed) return
    this.unsafe = true
    this.warning = reason
    this.tools.revoke()
    this.update()
    void this.serialize(async () => {
      await this.reclaimQueue()
      if ((reason !== "profile" || this.tools.mode) && this.active && !this.active.turn.done)
        await this.abort(this.active)
    }).catch(() => {
      if (!this.closed) this.uncertain()
    })
  }
  event(frame: Frame) {
    const run = this.active
    if (!run || this.closed) return
    const { turn } = run
    if (this.listening) run.tools?.event(frame)
    const message = frame.message
    if (
      frame.type === "model_change" ||
      frame.type === "model_changed" ||
      (frame.type === "tool_execution_start" && !run.tools)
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
    this.tools.revoke()
    this.update()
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
