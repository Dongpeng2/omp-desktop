import { randomUUID } from "node:crypto"
import { type TodoPhases, todoPhases } from "../../shared/todo"
import { DesktopError } from "../ipc"
import { type HostInput, hostInput } from "./registry"

type Proposal = Extract<HostInput, { toolName: "desk_plan" }>["args"]
export type PlanReview = Proposal & { revision: number; text: string }

export class Plans {
  private revision = 0
  private draft: { plan: PlanReview; phases: TodoPhases; id?: string } | undefined

  constructor(private readonly checkInput: (text: string) => void) {}

  private check({ goal, steps }: Proposal, text: string) {
    this.checkInput(goal)
    for (const step of steps) this.checkInput(step)
    this.checkInput(text)
  }

  replace(proposal: Proposal): PlanReview {
    this.cancel()
    const parsed = hostInput.safeParse({ toolName: "desk_plan", args: proposal })
    if (!parsed.success || parsed.data.toolName !== "desk_plan") throw new DesktopError("invalid")
    const { goal, steps } = parsed.data.args
    const phases = todoPhases.safeParse([
      { name: goal, tasks: steps.map((content) => ({ content, status: "pending" })) },
    ])
    if (!phases.success) throw new DesktopError("invalid")
    const text = `${goal}\n\n${steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`
    this.check(parsed.data.args, text)
    const plan = { goal, steps, text, revision: ++this.revision }
    this.draft = { plan, phases: phases.data }
    return structuredClone(plan)
  }

  private current(revision: number) {
    if (!this.draft || this.draft.plan.revision !== revision) throw new DesktopError("stale")
    return this.draft
  }

  edit(revision: number, proposal: Proposal): PlanReview {
    this.current(revision)
    return this.replace(proposal)
  }

  review(revision: number): { id: string; plan: PlanReview } {
    const draft = this.current(revision)
    this.cancel()
    this.check(draft.plan, draft.plan.text)
    draft.id = randomUUID()
    return { id: draft.id, plan: structuredClone(draft.plan) }
  }

  consume(id: string, revision: number): { text: string; phases: TodoPhases } {
    const draft = this.current(revision)
    if (!draft.id || draft.id !== id) throw new DesktopError("stale")
    this.cancel()
    this.check(draft.plan, draft.plan.text)
    return { text: draft.plan.text, phases: structuredClone(draft.phases) }
  }

  cancel(): void {
    delete this.draft?.id
  }

  clear(): void {
    this.draft = undefined
  }
}
