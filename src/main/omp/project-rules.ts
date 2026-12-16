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
import type { OwnerContext, WorkspaceContext, Write } from "../protection/records"
import { publish } from "../protection/writer"
import { captureProjectDocuments } from "./project-documents"
import { previewProjectTemplates, siblings, type TemplateLanguage } from "./project-templates"

type Request = FileTarget & { reviewId: string }
export type Application = Request & { planId: string; document: RuleDocument }
type Confirm = (ctx: WorkspaceContext, document: RuleDocument, suggestion: string) => Promise<void>
type Guard = (ctx: WorkspaceContext, document: RuleDocument) => void
type PlannedChange = Extract<RuleChange, { kind: "create" | "append" }> & {
  after: Buffer
  sha256: string
}
type Plan = {
  keys: readonly RuleKey[]
  index: object
  changes: Map<RuleDocument, PlannedChange>
}
type Review = {
  language: TemplateLanguage
  reviewId: string
  target: FileTarget
  generation: string
  context: WorkspaceContext
  snapshot?: object
  planId?: string
  plan?: Plan | "unsupported"
}

function canCreate(document: RuleDocument, keys: readonly RuleKey[]) {
  return document === "AGENTS.md" && keys.every((key) => key === "tdd" || key === "sdd")
}

type CreationGrant = {
  owner: WorkspaceContext
  workspaceId: string
  rootIdentity: string
  generation: string
  reviewId: string
  planId: string
  sha256: string
  indexRef: string
}

const creations = new WeakMap<Write, CreationGrant>()

export function consumeRuleCreation(ctx: OwnerContext, write: Write): boolean {
  const grant = creations.get(write)
  if (!grant) return false
  creations.delete(write)
  const { actor, after, index } = write
  return (
    ctx === grant.owner &&
    ctx.workspaceId === grant.workspaceId &&
    ctx.root.identity === grant.rootIdentity &&
    ctx.generation === grant.generation &&
    actor.kind === "rule-create" &&
    actor.reviewId === grant.reviewId &&
    actor.planId === grant.planId &&
    actor.sha256 === grant.sha256 &&
    after !== null &&
    hash("sha256", after) === grant.sha256 &&
    hash("sha256", JSON.stringify(index)) === grant.indexRef
  )
}

export class RulePreview {
  private slot?: Review

  constructor(
    private readonly context: (target: FileTarget) => WorkspaceContext,
    private readonly language: () => TemplateLanguage,
  ) {}

  reset() {
    if (this.slot) {
      this.slot.snapshot = undefined
      this.slot.plan = undefined
    }
    this.slot = undefined
  }

  reject({ projectId, workspaceId, reviewId, planId }: Application) {
    const slot = this.slot
    // 진행 중인 승인은 이미 plan을 꺼냈다. 뒤늦게 거절된 중복 요청으로 닫지 않는다.
    if (
      slot?.plan &&
      slot.reviewId === reviewId &&
      slot.planId === planId &&
      slot.target.projectId === projectId &&
      slot.target.workspaceId === workspaceId
    )
      this.reset()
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
    if (this.slot !== slot || this.language() !== slot.language) throw new DesktopError("stale")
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
    const slot: Review = {
      reviewId,
      target,
      generation: context.generation,
      context,
      language: this.language(),
    }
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

  private async verified(slot: Review, kind?: "create" | "append") {
    try {
      const snapshot = await captureProjectDocuments(this.check(slot))
      this.check(slot)
      if (kind === "create" && snapshot.documents["AGENTS.md"].kind !== "missing")
        throw new DesktopError("conflict")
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
      const result = previewProjectTemplates(slot.language, name, source.document, keys)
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
      else {
        const file: RuleChange = { name, kind, suggestion: result.suggestion }
        files.push(file)
        if (kind === "append" || canCreate(name, keys))
          changes.set(name, { ...file, after: result.bytes, sha256: hash("sha256", result.bytes) })
      }
    }
    if (!changes.size) {
      slot.plan = "unsupported"
      return { planId, files }
    }
    const { root, repository, objects } = this.check(slot)
    const index = await inspectIndex(root, repository, objects).catch((error) => {
      if (
        error instanceof DesktopError &&
        (error.code === "conflict" || error.code === "unsupported")
      )
        return error.code
      throw error
    })
    this.check(slot)
    if (slot.planId !== planId) throw new DesktopError("stale")
    if (typeof index === "string") return { planId, files, readOnly: index }
    slot.plan = { keys, index, changes }
    return { planId, files }
  }

  apply(request: Application, confirm: Confirm, guard: Guard) {
    return this.commit("append", request, confirm, guard)
  }

  create(request: Application, confirm: Confirm, guard: Guard) {
    return this.commit("create", request, confirm, guard)
  }

  private async commit(
    kind: "append" | "create",
    request: Application,
    confirm: Confirm,
    guard: Guard,
  ): Promise<RuleApplication> {
    const slot = this.review(request)
    const { planId, document } = request
    const { plan, context: ctx } = slot
    if (!plan || slot.planId !== planId) throw new DesktopError("stale")
    slot.plan = undefined
    try {
      if (plan === "unsupported") throw new DesktopError("unsupported")
      const change = plan.changes.get(document)
      if (change?.kind !== kind || (kind === "create" && !canCreate(document, plan.keys)))
        throw new DesktopError("unsupported")
      const { suggestion, after, sha256 } = change
      const { root, repository, objects, db } = ctx
      const editing =
        kind === "create" &&
        db.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM openEditor)
          OR EXISTS (SELECT 1 FROM editorDrafts WHERE rootIdentity=? AND pathKey='AGENTS.MD')`)
      const assertAccess = () => {
        if (slot.planId !== planId) throw new DesktopError("stale")
        this.check(slot)
        assertDocument(ctx, document)
        if (editing && editing.get(root.identity)) throw new DesktopError("conflict")
        guard(ctx, document)
      }
      const verify = async () => {
        assertAccess()
        const source = (await this.verified(slot, kind))[document]
        if (source.kind !== "present" && source.kind !== "missing") throw new DesktopError("stale")
        const result = previewProjectTemplates(slot.language, document, source.document, plan.keys)
        if (
          result.kind !== kind ||
          result.suggestion !== suggestion ||
          hash("sha256", result.bytes) !== sha256
        )
          throw new DesktopError("stale")
        const current = await inspectIndex(root, repository, objects)
        assertAccess()
        if (!isDeepStrictEqual(current, plan.index)) throw new DesktopError("conflict")
        return source.kind === "present"
          ? source.evidence
          : { before: { exists: false } as const, parentIdentity: root.identity }
      }
      await verify()
      await confirm(ctx, document, suggestion)
      const { before, parentIdentity } = await verify()
      const index = await captureIndex(root, repository, objects)
      assertAccess()
      if (
        !isDeepStrictEqual(indexVersion(index), plan.index) ||
        (kind === "create" &&
          index.git &&
          index.entries.some(
            (entry) =>
              (entry.mode === "120000" || entry.mode === "160000") &&
              entry.relativePath.toUpperCase() === "AGENTS.MD",
          ))
      )
        throw new DesktopError("conflict")
      const actor: Write["actor"] =
        kind === "create"
          ? { kind: "rule-create", reviewId: slot.reviewId, planId, sha256 }
          : { kind: "editor-save", draftId: planId, revision: 0 }
      const owner = { ...ctx, assertAccess }
      const write = { actor, relativePath: document, before, parentIdentity, after, index }
      if (kind === "create")
        creations.set(write, {
          owner,
          workspaceId: slot.target.workspaceId,
          rootIdentity: root.identity,
          generation: slot.generation,
          reviewId: slot.reviewId,
          planId,
          sha256,
          indexRef: hash("sha256", JSON.stringify(index)),
        })
      // 게시 오류만으로는 파일이 바뀌지 않았다고 판정할 수 없다.
      const ids = await publish(owner, [write]).catch(() => undefined)
      if (kind === "create") creations.delete(write)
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
