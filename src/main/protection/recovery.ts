import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Consent } from "../../shared/consent"
import type { Restored } from "../../shared/recovery"
import { DesktopError } from "../ipc"
import { history } from "./history"
import { acknowledge, type Observation, reattach } from "./interrupted"
import { recoveryList } from "./list"
import { type Plan, plan, selectedWrites } from "./plan"
import { project, selection } from "./projection"
import { assertOwner, type Context, type Expected, type OwnerContext } from "./records"
import { publish } from "./writer"

const lifetime = 5 * 60 * 1000
type Evidence = { scope: string; until: number } & (
  | { pending: Map<string, Observation> }
  | { plan: Plan; display: ReturnType<typeof project> }
)
function binding(ctx: OwnerContext) {
  return JSON.stringify([
    ctx.projectId,
    ctx.workspaceId,
    ctx.sessionId,
    ctx.generation,
    ctx.root.identity,
  ])
}
async function compare(ctx: Context, id: string) {
  return plan(ctx, await history(ctx, id))
}
function version(file: Expected, ko: boolean) {
  return file.exists ? file.sha256 : ko ? "파일 없음" : "Absent"
}

// One owner window, one review. A failed or cancelled review must be opened again.
export class Recovery {
  private evidence?: Evidence
  private expiry?: NodeJS.Timeout
  constructor(
    private readonly ask: (content: Consent) => Promise<void>,
    private readonly korean: () => boolean,
  ) {}
  clear() {
    clearTimeout(this.expiry)
    this.evidence = undefined
  }
  private take(ctx: OwnerContext) {
    const saved = this.evidence
    this.clear()
    if (!saved || saved.scope !== binding(ctx) || saved.until <= Date.now())
      throw new DesktopError("stale")
    assertOwner(ctx)
    return saved
  }
  private remember(ctx: OwnerContext) {
    assertOwner(ctx)
    this.expiry = setTimeout(() => this.clear(), lifetime).unref()
    return { scope: binding(ctx), until: Date.now() + lifetime }
  }
  async list(ctx: OwnerContext) {
    this.clear()
    const { view, pending } = await recoveryList(ctx)
    if (pending.size) this.evidence = { ...this.remember(ctx), pending }
    return view
  }
  async preview(ctx: Context, id: string) {
    this.clear()
    const original = await compare(ctx, id)
    const display = project(original, randomUUID())
    this.evidence = { ...this.remember(ctx), plan: original, display }
    return display.view
  }
  async restore(ctx: Context, previewId: string, ids: readonly string[]): Promise<Restored> {
    const saved = this.take(ctx)
    if (!("display" in saved) || previewId !== saved.display.view.previewId)
      throw new DesktopError("stale")
    const { view, choices } = saved.display
    const selected = selection(choices, ids)
    const writes = selectedWrites(saved.plan, previewId, selected)
    const ko = this.korean()
    const chosen = new Set(ids)
    const fields: Consent["fields"] = [
      { label: ko ? "작업 위치" : "Workspace", value: ctx.root.displayPath, code: true },
    ]
    for (const change of view.changes) {
      const lines = change.blocks.filter((b) => b.id && chosen.has(b.id)).map((b) => b.afterLine)
      const file = change.id && chosen.has(change.id)
      if (!file && !lines.length) continue
      const label = file
        ? ko
          ? "파일 전체"
          : "Entire file"
        : (ko ? "변경 후 시작 행: " : "After, starting lines: ") + lines.join(", ")
      fields.push({ label, value: change.path, code: true })
    }
    await this.ask({
      title: view.undo
        ? ko
          ? "이 복원을 취소할까요?"
          : "Undo this restore?"
        : ko
          ? "선택한 변경을 되돌릴까요?"
          : "Restore the selected changes?",
      fields,
      notice: ko
        ? "선택한 변경만 반영합니다. 스테이징 상태는 바꾸지 않습니다. 도중에 중단되면 처리된 파일과 남은 파일을 다시 확인하세요."
        : "Only the selection will change. Staged changes will stay intact. If interrupted, review completed and remaining files.",
      action: view.undo
        ? ko
          ? "복원 취소"
          : "Undo restore"
        : ko
          ? "선택 복원"
          : "Restore selection",
      destructive: true,
    })
    if (!isDeepStrictEqual(saved.plan, await compare(ctx, saved.plan.history.sourceId)))
      throw new DesktopError("conflict")
    if (saved.scope !== binding(ctx) || Date.now() >= saved.until) throw new DesktopError("stale")
    await publish(ctx, writes)
    const applied = writes.map((w) => w.relativePath)
    const unselected = new Set(view.changes.map((c) => c.path))
    for (const path of applied) unselected.delete(path)
    for (const path of view.conflicts) unselected.delete(path)
    const done = new Set(applied)
    return {
      applied,
      skipped: [...unselected],
      conflicts: view.conflicts.filter((path) => !done.has(path)),
    }
  }
  async acknowledge(ctx: OwnerContext, id: string) {
    const saved = this.take(ctx)
    const item = "pending" in saved && saved.pending.get(id)
    if (!item) throw new DesktopError("stale")
    const detached = item.state === "detached"
    if (
      item.state === "conflict" ||
      (detached && (item.held !== "owned" || item.stage === "unknown"))
    )
      throw new DesktopError("conflict")
    const ko = this.korean()
    await this.ask({
      title: detached
        ? ko
          ? "분리된 원본을 되돌릴까요?"
          : "Put the original file back?"
        : ko
          ? "현재 파일 상태를 유지할까요?"
          : "Keep the current file state?",
      fields: [
        { label: ko ? "작업 위치" : "Workspace", value: ctx.root.displayPath, code: true },
        { label: ko ? "대상" : "File", value: item.relativePath, code: true },
        {
          label: ko ? "작업 전 SHA-256" : "Previous SHA-256",
          value: version(item.before, ko),
          code: true,
        },
        {
          label: ko ? "현재 SHA-256" : "Current SHA-256",
          value: version(item.current, ko),
          code: true,
        },
        {
          label: ko ? "예정 SHA-256" : "Intended SHA-256",
          value: version(item.expected, ko),
          code: true,
        },
      ],
      notice: detached
        ? ko
          ? "기존 경로가 비어 있을 때만 같은 원본을 되돌리고 확인된 임시 파일을 정리합니다."
          : "Only the same original will be put back at its empty path. Verified temporary files will be removed."
        : ko
          ? "현재 상태를 기록하고 확인된 임시 파일만 정리합니다. 소유자가 불분명한 파일은 그대로 남깁니다."
          : "Record the current state. Remove only verified temporary files and leave unrecognized files intact.",
      action: detached
        ? ko
          ? "원본 되돌리기"
          : "Put back original"
        : ko
          ? "현재 상태 유지"
          : "Keep current state",
      destructive: true,
    })
    if (saved.scope !== binding(ctx) || Date.now() >= saved.until) throw new DesktopError("stale")
    if (detached) await reattach(ctx, item)
    else await acknowledge(ctx, item)
    return null
  }
}
