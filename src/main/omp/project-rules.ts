import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { FileTarget } from "../../shared/files"
import {
  type RuleChange,
  type RuleComparison,
  type RuleDocument,
  type RuleInspection,
  type RuleKey,
  ruleNames,
} from "../../shared/rules"
import { decodeFile } from "../files/codec"
import { DesktopError } from "../ipc"
import type { WorkspaceContext } from "../protection/records"
import { captureProjectDocuments } from "./project-documents"
import { previewProjectTemplates, siblings } from "./project-templates"

type Request = FileTarget & { reviewId: string }
type Review = {
  reviewId: string
  target: FileTarget
  generation: string
  context: WorkspaceContext
  // 이전 확인은 대조에만 쓰고 응답은 다시 확인한 원문으로 만든다.
  snapshot?: object
}

export class RulePreview {
  private slot?: Review

  constructor(private readonly context: (target: FileTarget) => WorkspaceContext) {}

  reset() {
    if (this.slot) this.slot.snapshot = undefined
    this.slot = undefined
  }

  close(reviewId: string) {
    if (this.slot?.reviewId === reviewId) this.reset()
    return null
  }

  private check(slot: Review, current?: WorkspaceContext) {
    if (this.slot !== slot) throw new DesktopError("stale")
    const ctx = current ?? this.context(slot.target)
    if (
      ctx.projectId !== slot.target.projectId ||
      ctx.workspaceId !== slot.target.workspaceId ||
      ctx.generation !== slot.generation ||
      ctx.root.identity !== slot.context.root.identity ||
      ctx.repository?.identity !== slot.context.repository?.identity
    )
      throw new DesktopError("stale")
    slot.context.assertAccess()
    return ctx
  }

  async inspect({ projectId, workspaceId }: FileTarget): Promise<RuleInspection> {
    this.reset()
    const target = { projectId, workspaceId }
    const context = this.context(target)
    const reviewId = randomUUID()
    const slot: Review = { reviewId, target, generation: context.generation, context }
    this.slot = slot
    try {
      this.check(slot, context)
      const snapshot = await captureProjectDocuments(context)
      this.check(slot)
      slot.snapshot = snapshot
      return {
        reviewId,
        documents: ruleNames.map((name) => ({ name, status: snapshot.documents[name].kind })),
        warning: snapshot.warning !== null,
      }
    } catch (error) {
      this.close(reviewId)
      throw error
    }
  }

  private async verified({ projectId, workspaceId, reviewId }: Request) {
    const slot = this.slot
    if (!slot?.snapshot || slot.reviewId !== reviewId) throw new DesktopError("stale")
    if (projectId !== slot.target.projectId || workspaceId !== slot.target.workspaceId)
      throw new DesktopError("stale")
    try {
      const snapshot = await captureProjectDocuments(this.check(slot))
      this.check(slot)
      if (!isDeepStrictEqual(slot.snapshot, snapshot)) throw new DesktopError("stale")
      return snapshot.documents
    } catch (error) {
      this.close(reviewId)
      throw error
    }
  }

  async read(request: Request & { document: RuleDocument }) {
    const documents = await this.verified(request)
    const source = documents[request.document]
    if (source.kind !== "present") throw new DesktopError("unsupported")
    return { text: decodeFile(source.document.bytes).text }
  }

  async compare(request: Request & { keys: readonly RuleKey[] }): Promise<RuleComparison> {
    const documents = await this.verified(request)
    const { keys } = request
    const files: RuleChange[] = []
    for (const name of ruleNames) {
      if (
        name !== "AGENTS.md" &&
        !keys.some((key) => key !== "tdd" && key !== "sdd" && siblings[key] === name)
      )
        continue
      const source = documents[name]
      if (source.kind === "name" || source.kind === "unreadable") {
        files.push({ name, kind: "blocked", reason: source.kind })
        continue
      }
      const result = previewProjectTemplates(name, source.document, keys, {})
      const { kind } = result
      if (kind === "conflict") files.push({ name, kind: "blocked", reason: result.reason })
      else if (kind === "unchanged") files.push({ name, kind })
      else if (kind === "review")
        files.push({
          name: "AGENTS.md",
          kind,
          blocked: result.blocked,
          suggestion: result.suggestion,
        })
      else files.push({ name, kind, suggestion: result.suggestion })
    }
    return { files }
  }
}
