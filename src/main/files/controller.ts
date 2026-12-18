import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { type BrowserWindow, safeStorage } from "electron"
import {
  type DocumentView,
  type EditorKey,
  type FileTarget,
  filesApi,
  type RetainedDraft,
} from "../../shared/files"
import { type RuleDocument, rulesApi } from "../../shared/rules"
import { choose, confirm } from "../dialogs"
import { type bindWindow, DesktopError } from "../ipc"
import { type Application, RulePreview } from "../omp/project-rules"
import { projectSkills } from "../omp/project-skills"
import { within } from "../paths"
import type { Helper } from "../protection/mutation"
import { assertOwner, type WorkspaceContext } from "../protection/records"
import { assertDocument, inspectMcp, listFolder, searchFiles } from "./browse"
import { openDocument } from "./document"
import { DraftEncryption } from "./draft-encryption"
import { EditorDrafts } from "./drafts"
import { inspectEditor, openEditor } from "./external"
import { retained, reviewDraft } from "./retained"
import { selectedCode, type TextRange } from "./selection"

type Scan = FileTarget & { scanId: string; cursor?: string }
type Active = {
  ctx: WorkspaceContext
  selectionGeneration: string
  document: Awaited<ReturnType<typeof openDocument>>
  handle: string
  revision: number
  retryKey?: true
}

function same(a: FileTarget, b: FileTarget) {
  return a.projectId === b.projectId && a.workspaceId === b.workspaceId
}

export class Files {
  private readonly drafts: EditorDrafts
  private readonly storage: DraftEncryption
  private scans = new Map<string, FileTarget & { control: AbortController }>()
  private generation = randomUUID()
  private readonly rules = new RulePreview(
    (target) => this.context(target, this.generation),
    () => (this.korean() ? "ko" : "en"),
  )
  private skillQuery?: WorkspaceContext
  private mcpQuery?: WorkspaceContext
  private inspection?: {
    id: string
    ctx: WorkspaceContext
    checks: Map<string, () => void>
  }
  private current?: Active
  private busy = false
  constructor(
    private readonly win: BrowserWindow,
    private readonly db: DatabaseSync,
    private readonly korean: () => boolean,
    private readonly context: (target: FileTarget, generation: string) => WorkspaceContext,
    helper: () => Helper,
    directory: string,
  ) {
    this.storage = new DraftEncryption(safeStorage, helper, directory)
    this.drafts = new EditorDrafts(db, this.storage)
    const invalidate = () => this.resetPreview()
    win.webContents.on("did-start-navigation", invalidate)
    win.webContents.on("render-process-gone", invalidate)
    win.once("closed", () => {
      this.storage.close()
      this.release()
      this.reset()
    })
  }
  get editing() {
    return this.busy || !!this.current
  }
  private resetPreview() {
    this.rules.reset()
    this.inspection = undefined
    // 진행 중인 확인도 다음 접근에서 중단하고, 정리가 끝날 때까지 점유를 유지한다.
    if (this.skillQuery) this.skillQuery.generation = ""
    if (this.mcpQuery) this.mcpQuery.generation = ""
  }
  reset() {
    this.generation = randomUUID()
    this.resetPreview()
    for (const scan of this.scans.values()) scan.control.abort()
    this.scans.clear()
  }
  private async scan(input: Scan & ({ query: string } | { folder: string })) {
    const { projectId, workspaceId, scanId, cursor } = input
    if (this.scans.size >= 8 || this.scans.has(scanId)) throw new DesktopError("busy")
    const ctx = this.context(input, this.generation)
    const control = new AbortController()
    this.scans.set(scanId, { projectId, workspaceId, control })
    try {
      return "query" in input
        ? await searchFiles(ctx, input.query, control.signal, cursor)
        : await listFolder(ctx, input.folder, cursor, control.signal)
    } finally {
      if (this.scans.get(scanId)?.control === control) this.scans.delete(scanId)
    }
  }
  private require(key: EditorKey) {
    const item = this.current
    if (
      !item ||
      !same(item.ctx, key) ||
      item.handle !== key.handle ||
      item.revision !== key.revision
    )
      throw new DesktopError("stale")
    return item
  }
  private async exclusive<T>(run: () => Promise<T>) {
    if (this.busy) throw new DesktopError("busy")
    this.busy = true
    try {
      return await run()
    } finally {
      this.busy = false
    }
  }
  private release() {
    if (this.current?.ctx.db.isOpen) this.current.ctx.db.exec("DELETE FROM openEditor")
    this.current = undefined
  }
  private inspectRead(file: FileTarget & { path: string; inspectionId?: string }) {
    if (file.inspectionId === undefined) return this.exclusive(() => this.read(file))
    const inspection = this.inspection
    if (!inspection || file.inspectionId !== inspection.id) throw new DesktopError("stale")
    const verify = inspection.checks.get(file.path)
    inspection.checks.clear()
    if (!verify || !same(inspection.ctx, file)) throw new DesktopError("stale")
    return this.exclusive(() =>
      this.read(file, () => {
        if (this.inspection !== inspection || this.generation !== inspection.ctx.generation)
          throw new DesktopError("stale")
        verify()
      }),
    )
  }
  private async read(file: FileTarget & { path: string }, verify?: () => void) {
    if (this.current) throw new DesktopError("busy")
    const selectionGeneration = this.generation
    const ctx = this.context(file, randomUUID())
    verify?.()
    const document = await openDocument(ctx, this.drafts, file.path)
    verify?.()
    const view = document.view()
    if (view.dirty) {
      const ko = this.korean()
      await confirm(this.win, ko, {
        title: ko ? "미저장 편집을 복구할까요?" : "Recover unsaved changes?",
        fields: [this.field(ctx, view)],
        notice: ko
          ? "이 Windows 사용자로 보관한 편집본을 엽니다. 디스크 파일은 바뀌지 않습니다."
          : "Open the draft kept for this Windows user. The file on disk will not change.",
        action: ko ? "복구" : "Recover",
      })
      verify?.()
      document.view()
    }
    const pathKey = view.relativePath.toUpperCase()
    const pending = ctx.db
      .prepare(
        "SELECT relativePath FROM mutations WHERE rootIdentity=? AND state NOT IN ('completed','cancelled')",
      )
      .all(ctx.root.identity)
    if (pending.some((row) => String(row.relativePath).toUpperCase() === pathKey))
      throw new DesktopError("conflict")
    ctx.db.prepare("INSERT INTO openEditor VALUES (?,?)").run(ctx.root.identity, pathKey)
    const { handle, revision } = view
    this.current = { ctx, selectionGeneration, document, handle, revision }
    return view
  }
  private field(ctx: WorkspaceContext, view: DocumentView) {
    return {
      label: this.korean() ? "파일" : "File",
      value: within(ctx.root.displayPath, view.relativePath),
      code: true,
    }
  }
  selection(key: EditorKey, range: TextRange) {
    return this.exclusive(async () => {
      const item = this.require(key)
      const check = () => {
        if (
          this.win.isDestroyed() ||
          item.selectionGeneration !== this.generation ||
          item !== this.current
        )
          throw new DesktopError("stale")
      }
      check()
      const raw = await item.document.text(item.revision)
      check()
      return selectedCode(item.document.view().relativePath, raw, range)
    })
  }

  review(
    request: Pick<RetainedDraft, "draftId" | "revision">,
    requireOwner: (w: FileTarget) => void,
  ) {
    return this.exclusive(async () => {
      if (this.current) throw new DesktopError("busy")
      const ko = this.korean()
      const generation = this.generation
      const check = () => {
        if (this.win.isDestroyed() || this.current || generation !== this.generation)
          throw new DesktopError("stale")
      }
      return reviewDraft(
        this.db,
        this.drafts,
        request,
        async (prompt) => {
          check()
          await confirm(this.win, ko, prompt)
          check()
        },
        async (target) => {
          check()
          try {
            requireOwner(target)
            const ctx = this.context(target, generation)
            if (ctx.root.identity !== target.rootIdentity) return false
            const doc = await openDocument(ctx, this.drafts, target.relativePath)
            if (!doc.view().dirty) throw new DesktopError("stale")
            return true
          } catch (error) {
            if (!(error instanceof DesktopError)) throw error
            // A different selected workspace is not a reason to bypass the ordinary editor.
            if (error.code === "stale") throw error
            if (
              error.code === "notFound" ||
              error.code === "unsupported" ||
              error.code === "denied"
            )
              return false
            throw error
          } finally {
            check()
          }
        },
        ko,
      )
    })
  }

  private async external({ ctx, document, revision }: Active) {
    const view = document.view()
    const ko = this.korean()
    const file = this.field(ctx, view)
    const editor = await inspectEditor(await choose(this.win, "exe"))
    await document.text(revision)
    await confirm(this.win, ko, {
      title: ko ? "외부 편집기로 열까요?" : "Open in an external editor?",
      fields: [
        { label: ko ? "프로그램" : "Program", value: editor.path, code: true },
        { label: "SHA-256", value: editor.sha256, code: true },
        file,
      ],
      notice: ko
        ? "선택한 프로그램을 사용자 권한으로 실행하고 디스크의 파일 경로 하나를 전달합니다. 미저장 편집은 전달하지 않습니다. 신뢰하는 프로그램만 여세요."
        : "Runs this program with your user permissions and passes only the file path, not unsaved edits. Choose a trusted program.",
      action: ko ? "외부에서 열기" : "Open externally",
    })
    await document.text(revision)
    await openEditor(editor, file.value, () => {
      assertDocument(ctx, view.relativePath)
      if (within(ctx.root.displayPath, view.relativePath) !== file.value)
        throw new DesktopError("stale")
    })
    return true as const
  }
  private get preview() {
    if (this.busy) throw new DesktopError("busy")
    return this.rules
  }

  private confirmRule(
    ctx: WorkspaceContext,
    name: RuleDocument,
    suggestion: string,
    action: "apply" | "create",
  ) {
    const ko = this.korean()
    const selected = this.db
      .prepare(`SELECT p.name, w.kind FROM projects p JOIN workspaces w ON w.projectId=p.id
      WHERE p.id=? AND w.id=? AND p.retiredAt IS NULL AND w.retiredAt IS NULL`)
      .get(ctx.projectId, ctx.workspaceId)
    if (!selected || typeof selected.name !== "string") throw new DesktopError("stale")
    const scope = selected.kind === "local" ? "Local" : "Worktree"
    const fields = [
      { label: ko ? "프로젝트" : "Project", value: `${selected.name} · ${scope}` },
      {
        label: ko ? "파일" : "File",
        value:
          action === "create"
            ? join(ctx.root.displayPath, "AGENTS.md")
            : within(ctx.root.displayPath, name),
        code: true,
      },
    ]
    if (action === "create") {
      return confirm(this.win, ko, {
        title: ko ? "새 규칙 문서를 만들까요?" : "Create a new rules file?",
        fields: [
          ...fields,
          { label: ko ? "새 파일 내용" : "New file contents", value: suggestion, multiline: true },
        ],
        notice: ko
          ? "원본이 없습니다. 새 파일은 UTF-8(BOM 없음, LF)으로 저장합니다. 암호화되지 않은 사본이 앱 데이터에 남고 자동 삭제되지 않습니다. 이미 시작한 세션은 새 규칙을 읽지 않을 수 있습니다."
          : "No original exists. Saves as UTF-8 without a BOM, with LF line endings. An unencrypted copy stays in app data and is not deleted automatically. Existing sessions may not read the new rules.",
        action: ko ? "만들기" : "Create",
      })
    }
    return confirm(this.win, ko, {
      title: ko ? "이 문서에 구역을 추가할까요?" : "Append sections to this file?",
      fields: [
        ...fields,
        { label: ko ? "추가할 내용" : "Sections to add", value: suggestion, multiline: true },
      ],
      notice: ko
        ? "기존 본문과 인코딩, 줄 끝을 유지합니다. 원본과 결과의 암호화되지 않은 사본이 앱 데이터에 남고 자동 삭제되지 않습니다. 이미 시작한 세션은 새 규칙을 읽지 않을 수 있습니다."
        : "Keeps the original text, encoding and line endings. Unencrypted copies of both versions stay in app data and are not deleted automatically. Existing sessions may not read the new rules.",
      action: ko ? "추가" : "Append",
    })
  }

  rejectRule(request: Application) {
    this.rules.reject(request)
  }

  writeRule(action: "apply" | "create", request: Application) {
    return this.exclusive(async () => {
      if (this.current) throw new DesktopError("busy")
      return this.rules[action](
        request,
        (ctx, name, text) => this.confirmRule(ctx, name, text, action),
        (ctx, name) => {
          if (this.win.isDestroyed() || this.generation !== ctx.generation)
            throw new DesktopError("stale")
          if (
            this.current ||
            this.db.prepare("SELECT 1 FROM openEditor LIMIT 1").get() ||
            this.drafts.dirty(ctx.root.identity, name)
          )
            throw new DesktopError("conflict")
        },
      )
    })
  }

  bind(handle: ReturnType<typeof bindWindow>) {
    handle(rulesApi.inspect, (q) => this.preview.inspect(q))
    handle(rulesApi.read, (q) => this.preview.read(q))
    handle(rulesApi.compare, (q) => this.preview.compare(q))
    handle(rulesApi.close, ({ reviewId, planId }) => this.preview.close(reviewId, planId))
    handle(filesApi.inspectMcp, async (target) => {
      if (this.mcpQuery) throw new DesktopError("busy")
      const ctx = this.context(target, this.generation)
      this.mcpQuery = ctx
      try {
        const result = await inspectMcp(ctx)
        if (ctx.generation !== this.generation) throw new DesktopError("stale")
        ctx.assertAccess()
        return result
      } finally {
        this.mcpQuery = undefined
      }
    })
    handle(filesApi.skills, async (target) => {
      if (this.skillQuery) throw new DesktopError("busy")
      this.inspection = undefined
      const ctx = this.context(target, this.generation)
      this.skillQuery = ctx
      try {
        const checks = new Map<string, () => void>()
        const result = await projectSkills(ctx, (path, verify) => checks.set(path, verify))
        if (ctx.generation !== this.generation) throw new DesktopError("stale")
        const now = this.context(target, this.generation)
        if (
          !same(now, ctx) ||
          now.root.identity !== ctx.root.identity ||
          now.repository?.identity !== ctx.repository?.identity
        )
          throw new DesktopError("stale")
        ctx.assertAccess()
        const inspectionId = randomUUID()
        this.inspection = { id: inspectionId, ctx, checks }
        return { ...result, inspectionId }
      } finally {
        this.skillQuery = undefined
      }
    })
    handle(filesApi.list, (q) => this.scan(q))
    handle(filesApi.search, (q) => this.scan(q))
    handle(filesApi.cancel, (q) => {
      const scan = this.scans.get(q.scanId)
      if (!scan || !same(q, scan)) return false
      scan.control.abort()
      return true
    })
    handle(filesApi.retained, ({ cursor }) => retained(this.db, cursor))
    handle(filesApi.pending, (w) => {
      const ctx = this.context(w, this.generation)
      assertOwner(ctx)
      return this.drafts.list(w.workspaceId, ctx.root.identity).map((x) => x.relativePath)
    })
    handle(filesApi.read, (f) => this.inspectRead(f))
    handle(filesApi.draft, (key) => {
      if (this.busy) throw new DesktopError("busy")
      const item = this.require(key)
      const apply = () => {
        item.revision = item.document.draft(key.revision, key.text).revision
        return item.revision
      }
      if (this.storage.ready) return apply()
      if (!item.retryKey) {
        item.retryKey = true
        return apply()
      }
      return this.exclusive(async () => {
        const check = () => {
          if (this.win.isDestroyed() || this.require(key) !== item) throw new DesktopError("stale")
          item.document.view()
        }
        await this.storage.prepare(undefined, true, check)
        check()
        return apply()
      })
    })
    handle(filesApi.save, (key) =>
      this.exclusive(async () => {
        const item = this.require(key)
        const ko = this.korean()
        const result = await item.document.save(key.revision, async (view) => {
          await confirm(this.win, ko, {
            title: ko ? "편집한 파일을 저장할까요?" : "Save your edits?",
            fields: [this.field(item.ctx, view)],
            notice: ko
              ? "파일을 바꾸고 앱 데이터에 복구용 원본과 저장 결과의 암호화되지 않은 사본을 남깁니다. 사본은 자동 삭제되지 않습니다."
              : "Replaces this file and keeps unencrypted copies of the original and saved versions in app data for recovery. Copies are not deleted automatically.",
            action: ko ? "저장" : "Save",
          })
          return true
        })
        item.revision = result.revision
        return result
      }),
    )
    handle(filesApi.editor, (key) => this.exclusive(() => this.external(this.require(key))))
    handle(filesApi.discard, (key) =>
      this.exclusive(async () => {
        const { ctx, document } = this.require(key)
        const view = document.view()
        if (!view.dirty) throw new DesktopError("stale")
        const ko = this.korean()
        await confirm(this.win, ko, {
          title: ko ? "미저장 편집을 폐기할까요?" : "Discard unsaved changes?",
          fields: [this.field(ctx, view)],
          notice: ko
            ? "보관한 편집본을 되살릴 수 없습니다. 디스크 파일은 그대로 둡니다."
            : "The saved draft cannot be restored. The file on disk is unchanged.",
          action: ko ? "폐기" : "Discard",
          destructive: true,
        })
        document.discard(key.revision)
        this.release()
        return true as const
      }),
    )
    handle(filesApi.close, (key) => {
      if (this.busy) throw new DesktopError("busy")
      this.require(key)
      this.release()
      return true as const
    })
  }
}
