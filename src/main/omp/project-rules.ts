import { hash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { FileTarget } from "../../shared/files"
import {
  type RuleApplication,
  type RuleChange,
  type RuleComparison,
  type RuleDocument,
  type RuleInspection,
  type RuleKey,
  ruleNames,
} from "../../shared/rules"
import { assertDocument } from "../files/browse"
import { decodeFile } from "../files/codec"
import { DesktopError } from "../ipc"
import { captureIndex, indexVersion, inspectIndex } from "../protection/git-index"
import { inspectFile } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { publish } from "../protection/writer"
import { captureProjectDocuments } from "./project-documents"
import { previewProjectTemplates, siblings } from "./project-templates"

type Request = FileTarget & { reviewId: string }
type PlannedChange = RuleChange & { output?: { after: Buffer; sha256: string } }
type Plan = {
  keys: readonly RuleKey[]
  index?: object
  changes: Map<RuleDocument, PlannedChange>
}
type Review = {
  reviewId: string
  target: FileTarget
  generation: string
  context: WorkspaceContext
  snapshot?: object
  planId?: string
  plan?: Plan
}

export class RulePreview {
  private slot?: Review

  constructor(private readonly context: (target: FileTarget) => WorkspaceContext) {}

  reset() {
    if (this.slot) {
      this.slot.snapshot = undefined
      this.slot.plan = undefined
    }
    this.slot = undefined
  }

  close(reviewId: string, planId?: string) {
    const slot = this.slot
    if (slot?.reviewId !== reviewId) return null
    if (planId === undefined) this.reset()
    else if (planId === slot.planId) {
      slot.planId = undefined
      slot.plan = undefined
    }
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

  private review({ projectId, workspaceId, reviewId }: Request) {
    const slot = this.slot
    if (!slot?.snapshot || slot.reviewId !== reviewId) throw new DesktopError("stale")
    if (projectId !== slot.target.projectId || workspaceId !== slot.target.workspaceId)
      throw new DesktopError("stale")
    return slot
  }

  private async verified(slot: Review) {
    try {
      const snapshot = await captureProjectDocuments(this.check(slot))
      this.check(slot)
      if (!isDeepStrictEqual(slot.snapshot, snapshot)) throw new DesktopError("stale")
      return snapshot.documents
    } catch (error) {
      this.close(slot.reviewId)
      throw error
    }
  }

  async read(request: Request & { document: RuleDocument }) {
    const slot = this.review(request)
    slot.planId = undefined
    slot.plan = undefined
    const documents = await this.verified(slot)
    const source = documents[request.document]
    if (source.kind !== "present") throw new DesktopError("unsupported")
    return { text: decodeFile(source.document.bytes).text }
  }

  async compare(request: Request & { keys: readonly RuleKey[] }): Promise<RuleComparison> {
    const slot = this.review(request)
    const planId = randomUUID()
    slot.planId = planId
    slot.plan = undefined
    const keys = [...request.keys]
    const documents = await this.verified(slot)
    if (slot.planId !== planId) throw new DesktopError("stale")

    const changes = new Map<RuleDocument, PlannedChange>()
    const files: RuleChange[] = []
    function add(file: RuleChange, after?: Buffer) {
      const output = after && { after, sha256: hash("sha256", after) }
      changes.set(file.name, { ...file, output })
      files.push(file)
    }
    for (const name of ruleNames) {
      if (
        name !== "AGENTS.md" &&
        !keys.some((key) => key !== "tdd" && key !== "sdd" && siblings[key] === name)
      )
        continue
      const source = documents[name]
      if (source.kind === "name" || source.kind === "unreadable") {
        add({ name, kind: "blocked", reason: source.kind })
        continue
      }
      const result = previewProjectTemplates(name, source.document, keys, {})
      const { kind } = result
      if (kind === "conflict") add({ name, kind: "blocked", reason: result.reason })
      else if (kind === "unchanged") add({ name, kind })
      else if (kind === "review")
        add({
          name: "AGENTS.md",
          kind,
          blocked: result.blocked,
          suggestion: result.suggestion,
        })
      else
        add(
          { name, kind, suggestion: result.suggestion },
          kind === "append" ? result.bytes : undefined,
        )
    }
    let index: object | undefined
    if (files.some((file) => file.kind === "append")) {
      const { root, repository, objects } = this.check(slot)
      let readOnly: RuleComparison["readOnly"]
      try {
        index = await inspectIndex(root, repository, objects)
      } catch (error) {
        if (
          !(error instanceof DesktopError) ||
          (error.code !== "conflict" && error.code !== "unsupported")
        )
          throw error
        readOnly = error.code
      }
      this.check(slot)
      if (slot.planId !== planId) throw new DesktopError("stale")
      if (readOnly) return { planId, files, readOnly }
    }
    slot.plan = { keys, index, changes }
    return { planId, files }
  }

  async apply(
    request: Request & { planId: string; document: RuleDocument },
    confirm: (ctx: WorkspaceContext, document: RuleDocument, suggestion: string) => Promise<void>,
    guard: (ctx: WorkspaceContext, document: RuleDocument) => void,
  ): Promise<RuleApplication> {
    const slot = this.review(request)
    const { planId, document } = request
    const { plan, context: ctx } = slot
    if (!plan || slot.planId !== planId) throw new DesktopError("stale")
    slot.plan = undefined
    try {
      const change = plan.changes.get(document)
      if (change?.kind !== "append" || !change.output || !plan.index)
        throw new DesktopError("unsupported")
      const { suggestion } = change
      const { after, sha256 } = change.output
      const { root, repository, objects, db } = ctx
      const assertAccess = () => {
        if (slot.planId !== planId) throw new DesktopError("stale")
        this.check(slot)
        assertDocument(ctx, document)
        guard(ctx, document)
      }
      const verify = async () => {
        assertAccess()
        const source = (await this.verified(slot))[document]
        if (source.kind !== "present") throw new DesktopError("stale")
        const result = previewProjectTemplates(document, source.document, plan.keys)
        if (
          result.kind !== "append" ||
          result.suggestion !== suggestion ||
          hash("sha256", result.bytes) !== sha256
        )
          throw new DesktopError("stale")
        const current = await inspectIndex(root, repository, objects)
        assertAccess()
        if (!isDeepStrictEqual(current, plan.index)) throw new DesktopError("conflict")
        return source.evidence
      }
      await verify()
      await confirm(ctx, document, suggestion)
      const { before, parentIdentity } = await verify()
      const index = await captureIndex(root, repository, objects)
      assertAccess()
      if (!isDeepStrictEqual(indexVersion(index), plan.index)) throw new DesktopError("conflict")
      const actor = { kind: "editor-save", draftId: planId, revision: 0 } as const
      // 게시 오류만으로는 파일이 바뀌지 않았다고 판정할 수 없다.
      const ids = await publish({ ...ctx, assertAccess }, [
        { actor, relativePath: document, before, parentIdentity, after, index },
      ]).catch(() => undefined)
      try {
        assertAccess()
        const currentIndex = await inspectIndex(root, repository, objects)
        assertAccess()
        const current = await inspectFile(root, document, 1024 * 1024)
        assertAccess()
        if (
          current.parentIdentity !== parentIdentity ||
          !isDeepStrictEqual(currentIndex, plan.index) ||
          db
            .prepare(`SELECT 1 FROM mutations WHERE (workspaceId=? OR rootIdentity=?)
            AND state NOT IN ('completed','cancelled')`)
            .get(ctx.workspaceId, root.identity)
        )
          return { status: "uncertain" }
        const receipt = db
          .prepare(`SELECT id,stagedIdentity FROM mutations
          WHERE workspaceId=? AND rootIdentity=? AND relativePath=? AND intent=? AND state='completed'`)
          .get(ctx.workspaceId, root.identity, document, JSON.stringify(actor))
        if (!ids && !receipt && isDeepStrictEqual(current.before, before))
          return { status: "unchanged" }
        if (
          receipt &&
          receipt.id === ids?.[0] &&
          current.before.exists &&
          current.before.identity === receipt.stagedIdentity &&
          current.before.sha256 === sha256
        )
          return { status: "applied" }
        return { status: "uncertain" }
      } catch {
        return { status: "uncertain" }
      }
    } finally {
      if (slot.planId === planId) this.close(slot.reviewId)
    }
  }
}
