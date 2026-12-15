import type { ApprovalMode } from "../../shared/runtime"
import type { TodoPhases } from "../../shared/todo"
import type { Plan, ToolRequest, ToolState } from "../../shared/tools"
import { DesktopError } from "../ipc"
import { checkInput } from "../omp/chat-options"
import type { Rpc } from "../omp/rpc"
import type { Context, Manifest } from "../protection/records"
import { checkpoint, finishCheckpoint } from "../protection/snapshot"
import { RememberedReads } from "./disclosure"
import { fileAction } from "./file-action"
import { Plans } from "./plans"
import type { ToolMode } from "./registry"
import { ToolRun } from "./run"
import { implementation } from "./switch"
import { Todos } from "./todo"

export type ChatClient = Pick<Rpc, "request"> & { toolMode?: ToolMode }
type Access = {
  check(): void
  reviewFile(
    request: Extract<ToolRequest, { kind: "read" | "write" }>,
    remember: boolean,
    signal: AbortSignal,
  ): Promise<void>
  context(): Context
  update(): void
  notice(kind: "approval" | "question", target: string): void
  fail(): void
}
// 계획과 읽기 권한은 세션의 같은 연결에서만 공유한다. 승인·질문·파일 변경은 한 실행에만 속한다.
export class SessionTools {
  private readonly plans = new Plans(checkInput)
  private readonly reads = new RememberedReads()
  private readonly tracker: Todos
  private todos: TodoPhases = []
  private plan?: Plan
  private reviewId?: string
  private activation?: { undo: () => Promise<void>; previous: TodoPhases }
  private point?: { ctx: Context; manifest: Manifest }
  private last?: ToolRun
  constructor(
    private readonly rpc: Rpc,
    private readonly client: ChatClient,
    private readonly permission: ApprovalMode,
    private readonly access: Access,
  ) {
    this.tracker = new Todos(client)
  }
  get currentTodos() {
    return this.todos
  }
  get mode() {
    return this.client.toolMode
  }
  state(): ToolState | undefined {
    const mode = this.mode
    if (!mode) return
    return {
      mode,
      calls: [],
      requests: [],
      ...this.last?.view(),
      todos: this.todos,
      remembered: this.reads.any,
      plan: this.plan,
    }
  }
  async load() {
    if (this.mode) this.todos = await this.tracker.read()
  }
  forget() {
    this.reads.clear()
    this.access.update()
  }
  cancel(id?: string) {
    if (id && this.reviewId !== id) return
    this.reviewId = undefined
    this.plans.cancel()
  }
  edit(revision: number, proposal: Pick<Plan, "goal" | "steps"> | null) {
    if (this.mode !== "plan" || this.plan?.revision !== revision) throw new DesktopError("stale")
    this.cancel()
    if (proposal) this.plan = this.plans.edit(revision, proposal)
    else {
      this.plans.clear()
      this.plan = undefined
    }
    this.access.update()
  }
  review(revision: number) {
    if (this.mode !== "plan") throw new DesktopError("denied")
    const review = this.plans.review(revision)
    this.reviewId = review.id
    return review
  }
  consume(id: string, revision: number) {
    if (this.mode !== "plan" || id !== this.reviewId) throw new DesktopError("stale")
    this.reviewId = undefined
    return this.plans.consume(id, revision)
  }
  async activate(phases: TodoPhases, check: () => void) {
    if (this.mode !== "plan" || this.activation) throw new DesktopError("denied")
    const undo = await implementation(this.rpc, this.todos, phases, check)
    this.activation = { undo, previous: this.todos }
    this.reads.clear()
    this.client.toolMode = "implement"
    this.todos = phases
  }
  approved() {
    this.activation = undefined
    this.plans.clear()
    this.plan = undefined
  }
  async rollback() {
    if (!this.activation) return
    const { undo, previous } = this.activation
    this.activation = undefined
    await undo()
    this.client.toolMode = "plan"
    this.todos = previous
  }
  async begin(id: string, check: () => void) {
    const mode = this.mode
    if (!mode) return
    this.cancel()
    const ctx = this.access.context()
    if (mode === "implement") {
      const { manifest } = await checkpoint(
        {
          ...ctx,
          assertAccess: () => {
            check()
            ctx.assertAccess()
          },
        },
        id,
      )
      this.point = { ctx, manifest }
    }
    check()
    const run = new ToolRun(this.permission, mode, this.rpc, {
      ...this.access,
      execute: async (host, effect) => {
        const { input } = host
        if (input.toolName === "desk_plan") {
          this.plan = this.plans.replace(input.args)
          this.access.update()
          return "Plan submitted for review. Implementation has not started."
        }
        if (input.toolName === "desk_todo") {
          this.todos = await this.tracker.replace(this.todos, input.args.phases, effect.check)
          this.access.update()
          return "Todo list updated."
        }
        return fileAction(ctx, this.point?.manifest, this.permission, this.reads, host, effect)
      },
    })
    this.last = run
    return run
  }
  revoke() {
    this.reads.clear()
    this.cancel()
    this.last?.revoke()
  }
  async finish(interrupted: boolean) {
    this.last?.revoke()
    await this.last?.drain()
    if (this.point) {
      const { ctx, manifest } = this.point
      await finishCheckpoint(ctx, manifest.id, interrupted)
      this.point = undefined
    }
  }
}
