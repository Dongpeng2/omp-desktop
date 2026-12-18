import { hash, randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { app, type BrowserWindow, type WebFrameMain } from "electron"
import { recordedRolesApi } from "../shared/catalog"
import { changesApi, type GitLink } from "../shared/changes"
import { chatApi, type Receipt, type SessionKey } from "../shared/chat"
import { appendComment, codeLocation } from "../shared/code-comment"
import { type CodeRequest, type CodeResult, filesApi } from "../shared/files"
import { type NoticeDisplay, notificationApi } from "../shared/notifications"
import { checkpointApi, type RecoverySession } from "../shared/recovery"
import { rulesApi } from "../shared/rules"
import type { ApprovalMode } from "../shared/runtime"
import type { BooleanChange, SettingVersion } from "../shared/runtime-api"
import {
  type Edit,
  type Page,
  type Scope,
  type Snapshot,
  sessionApi,
  type Workspace,
} from "../shared/session"
import { usageApi } from "../shared/usage"
import { Chat } from "./chat"
import { confirm } from "./dialogs"
import { Files } from "./files/controller"
import { Review, source } from "./git/review"
import { type bindWindow, DesktopError } from "./ipc"
import { NotificationStore } from "./notifications/store"
import { checkInput } from "./omp/chat-options"
import { readDefinitions } from "./omp/definition-summary"
import { history } from "./omp/history"
import { readRecordedRoles } from "./omp/model-roles"
import { type Original, SessionSource } from "./omp/original"
import { readProfile } from "./omp/profile"
import type { Application } from "./omp/project-rules"
import { type Rpc, RpcError } from "./omp/rpc"
import { previewBoolean, readRecordedSettings, readSettingRecord } from "./omp/settings-boolean"
import { readResult } from "./omp/transcript"
import { inspectRoot } from "./paths"
import type { Projects } from "./projects"
import { Objects, separate } from "./protection/objects"
import {
  assertScope,
  type Context,
  type OwnerContext,
  type WorkspaceContext,
} from "./protection/records"
import { Recovery } from "./protection/recovery"
import { Requests } from "./requests"
import { checkRestricted, type Runtime } from "./runtime"
import { SessionIndex } from "./session-index"
import { ToolChannel } from "./tools/channel"
import { fileReview, planReview } from "./tools/consent"
import { shareable } from "./tools/disclosure"
import { Registry, type ToolMode } from "./tools/registry"
import type { ChatClient } from "./tools/session"
import { idle } from "./updates/startup"
import { live } from "./usage/live"
import { report } from "./usage/report"
import { Worktrees } from "./worktrees"

declare const __MUTATION_SHA256__: string
function mutationHelper() {
  return {
    path: join(app.isPackaged ? process.resourcesPath : __dirname, "protection", "mutation.exe"),
    sha256: __MUTATION_SHA256__,
  }
}
type Location = Pick<Workspace, "projectId" | "workspaceId">
type Activation = { mode?: ToolMode; prior?: ToolMode }
type Connection = Awaited<ReturnType<Runtime["startSession"]>> & {
  mode: ApprovalMode
  client: ChatClient
  channel: ToolChannel
  listen(control: Chat): void
  source: SessionSource
  workspace: Workspace
  original: Awaited<ReturnType<SessionSource["open"]>>
}
type Active = Connection & SessionKey & { cursor?: string; control: Chat; page: Page }
type CodeAttempt = {
  owner: Active
  frame: WebFrameMain
  access: () => void
  operation: string
  revision: number
  digest: string
  attachmentId?: string
  cancelled?: true
}

function sessionName(title: string, ko: boolean) {
  return title || (ko ? "새 세션" : "New session")
}

export class Sessions {
  private readonly index: SessionIndex
  private readonly trees: Worktrees
  private current?: Active
  private attempt?: CodeAttempt
  private changes = new Review()
  private readonly recovery: Recovery
  readonly files: Files
  private objects?: Objects
  private readonly openSessions = new Map<string, Active>()
  private readonly requests: Requests
  private readonly notifications: NotificationStore
  private shown?: {
    id: string
    receipt: string
    generation?: string
    availability: string
    request: boolean
  }
  private readonly blocked = new Set<string>()
  private readonly sending = new Set<string>()
  private closing = false
  private editor?: SessionKey
  private pendingFlush?: { id: string; done: (proof: Receipt | null | false) => void }
  get needsFlush() {
    return this.editor !== undefined || this.files.editing
  }

  requireUpdate() {
    if (
      this.closing ||
      this.sending.size ||
      this.blocked.size ||
      this.pendingFlush ||
      !idle(this.db)
    )
      throw new DesktopError("busy")
    this.requireIdle()
  }

  requireFilesClosed() {
    if (this.files.editing) throw new DesktopError("busy")
  }

  requireIdle(projectId?: string) {
    this.requireFilesClosed()
    for (const item of this.openSessions.values()) {
      if ((!projectId || item.projectId === projectId) && item.control.busy)
        throw new DesktopError("busy")
    }
  }

  private resetSelections() {
    this.attempt = undefined
    this.changes = new Review()
    this.files.reset()
  }

  deselect() {
    this.resetSelections()
    this.recovery.clear()
    this.current = undefined
    this.editor = undefined
  }

  private requireOwner(s: SessionKey) {
    const link = this.openSessions.get(s.sessionId)
    if (
      !link ||
      s.projectId !== link.projectId ||
      s.workspaceId !== link.workspaceId ||
      s.generation !== link.generation
    )
      throw new DesktopError("stale")
    this.trees.require(s.projectId, s.workspaceId)
    this.saved(s)
    return link
  }
  private require(s: SessionKey) {
    const link = this.requireOwner(s)
    if (link.rpc.disconnected) throw new DesktopError("stale")
    return link
  }
  private async submit<T>(input: SessionKey, start: (owner: Chat) => Promise<T>, queued = false) {
    const item = this.require(input)
    if (queued) return start(item.control)
    if (this.sending.has(item.workspaceId)) throw new DesktopError("busy")
    this.sending.add(item.workspaceId)
    try {
      return await start(item.control)
    } finally {
      this.sending.delete(item.workspaceId)
    }
  }
  private toolFields(key: SessionKey, link: Connection) {
    const ko = this.korean()
    if (this.require(key) !== this.current || this.blocked.has(key.projectId) || this.closing)
      throw new DesktopError("stale")
    return [
      { label: ko ? "세션" : "Chat", value: sessionName(link.original.title, ko), code: false },
      { label: ko ? "작업 위치" : "Workspace", value: link.workspace.displayPath, code: true },
    ]
  }
  private async switchTools(s: SessionKey, mode?: ToolMode) {
    const active = this.require(s)
    const prior = this.requests.tools(s)
    const check = () => {
      if (
        this.current !== active ||
        this.require(s) !== active ||
        this.closing ||
        this.blocked.has(s.projectId) ||
        active.control.busy ||
        this.requests.held(s).length
      )
        throw new DesktopError("busy")
      if (prior === "plan" && mode !== "plan") throw new DesktopError("denied")
      if (
        this.requests.tools(s) !== prior ||
        this.projects.require(s.projectId).mode !== active.mode
      )
        throw new DesktopError("stale")
    }
    check()
    if (prior === mode) return this.open(s, s)
    if (mode) {
      const ko = this.korean()
      const plan = mode === "plan"
      await confirm(this.win, ko, {
        title: plan
          ? ko
            ? "이 세션에서 계획 도구를 켤까요?"
            : "Enable planning tools for this chat?"
          : ko
            ? "이 세션에서 구현 도구를 켤까요?"
            : "Enable implementation tools for this chat?",
        fields: [
          {
            label: ko ? "작업 위치" : "Workspace",
            value: active.workspace.displayPath,
            code: true,
          },
          { label: ko ? "세션" : "Chat", value: sessionName(active.original.title, ko) },
          {
            label: ko ? "범위" : "Scope",
            value: plan
              ? ko
                ? "질문·할 일·파일 읽기. 계획 승인 전에는 파일을 변경하지 않습니다."
                : "Questions, tasks and file reads. Files cannot change until you approve a plan."
              : ko
                ? "질문·할 일·파일 읽기와 생성·수정·삭제"
                : "Questions, tasks, reading, creating, editing and deleting files",
          },
        ],
        notice: ko
          ? "이 세션에서 계속 사용합니다. 읽은 파일은 모델에 전송됩니다. 구현 시 폴더의 파일과 Git 인덱스가 복구용으로 이 기기에 암호화 없이 보관되며 자동 삭제되지 않습니다."
          : "Stays on for this chat. Files read are sent to the model. During implementation, folder files and the Git index are kept locally for recovery, unencrypted and without automatic deletion.",
        action: plan
          ? ko
            ? "계획 도구 켜기"
            : "Enable planning"
          : ko
            ? "구현 도구 켜기"
            : "Enable implementation",
      })
      check()
    }
    await this.runtime.finish(active.rpc)
    return this.open(s, s, undefined, { mode, prior })
  }
  private async conflict(key: SessionKey, workspace: Workspace) {
    const others = () =>
      Array.from(this.openSessions.values()).filter(
        (s) =>
          s.workspaceId === key.workspaceId && s.sessionId !== key.sessionId && s.control.running,
      )
    const running = others()
    if (!running.length) return
    const ko = this.korean()
    await confirm(this.win, ko, {
      title: ko ? "같은 폴더에서 작업을 계속할까요?" : "Continue in the same folder?",
      fields: [
        { label: ko ? "작업 위치" : "Workspace", value: workspace.displayPath, code: true },
        ...running.map((s) => ({
          label: ko ? "실행 중인 세션" : "Running session",
          value: sessionName(s.original.title, ko),
        })),
        {
          label: ko ? "새 요청 세션" : "New request",
          value: sessionName(this.index.require(key).session.title, ko),
        },
      ],
      notice: ko
        ? "여러 세션이 같은 파일을 변경하면 충돌할 수 있습니다. 가능하면 별도 Worktree에서 시작하세요."
        : "Sessions may change the same files. Use a separate worktree when possible.",
      action:
        workspace.kind === "local"
          ? ko
            ? "Local 계속"
            : "Continue in Local"
          : ko
            ? "같은 위치에서 계속"
            : "Continue here",
    })
    if (others().some((s) => !running.includes(s))) throw new DesktopError("stale")
  }

  private makeChat(key: SessionKey, link: Connection) {
    const { displayPath } = link.workspace
    const control = new Chat(key, link, this.requests, {
      cwd: displayPath,
      mode: link.mode,
      reviewFile: (request, remember, signal) => {
        const fields = this.toolFields(key, link)
        return confirm(
          this.win,
          this.korean(),
          fileReview(this.korean(), fields, request, remember),
          signal,
        )
      },
      confirmPlan: (text, todos, model) => {
        const ko = this.korean()
        const fields = this.toolFields(key, link)
        fields.push({ label: ko ? "모델" : "Model", value: model, code: true })
        return confirm(this.win, ko, planReview(ko, fields, text, todos))
      },
      context: () => ({
        ...this.protection(key, () => {
          // 끊긴 실행도 같은 소유자일 때만 체크포인트를 정산한다.
          const active = this.requireOwner(key)
          if (active.rpc !== link.rpc || this.projects.require(key.projectId).mode !== link.mode)
            throw new DesktopError("stale")
        }),
        ...key,
      }),
      check: () => {
        const current = this.require(key)
        if (current.rpc !== link.rpc || this.projects.require(key.projectId).mode !== link.mode)
          throw new DesktopError("stale")
      },
      canSend: () => {
        if (this.closing || this.blocked.has(key.projectId) || this.runtime.active)
          throw new DesktopError("busy")
      },
      sameRoot: () => this.conflict(key, link.workspace),
      publish: (event) => {
        if (!this.win.isDestroyed() && !this.win.webContents.isDestroyed())
          this.win.webContents.send("chat:update", event)
      },
      displayed: () => this.current?.generation === key.generation,
      notice: (id) => this.changed(id, key),
    })
    link.listen(control)
    return control
  }

  private async discard(link: Active, id: string) {
    const item = this.requests.record(link, id)
    const ko = this.korean()
    await confirm(this.win, ko, {
      title: ko ? "보존한 입력을 폐기할까요?" : "Discard the saved input?",
      fields: [
        { label: ko ? "세션" : "Session", value: sessionName(link.original.title, ko) },
        { label: ko ? "작업 위치" : "Workspace", value: link.workspace.displayPath, code: true },
        { label: ko ? "입력" : "Input", value: item.body },
      ],
      notice: ko
        ? "이 입력은 복구할 수 없습니다. OMP 대화와 현재 초안은 유지합니다."
        : "This input cannot be restored. Your OMP history and current draft will be kept.",
      action: ko ? "폐기" : "Discard",
      destructive: true,
    })
  }

  private async stop(items: Active[]) {
    for (const item of items) {
      if (item.control.running) await item.control.stop()
    }
  }

  async revoke(projectId: string, ask: (running: string[], recovered: number) => Promise<void>) {
    if (this.closing || this.blocked.has(projectId)) throw new DesktopError("busy")
    this.blocked.add(projectId)
    try {
      const links = Array.from(this.openSessions.values()).filter((s) => s.projectId === projectId)
      let recovered = 0
      for (const item of links) recovered += await item.control.reclaim()
      await ask(
        links
          .filter((s) => s.control.running)
          .map((s) => sessionName(s.original.title, this.korean())),
        recovered,
      )
      await this.stop(links)
      await this.release(projectId)
    } finally {
      this.blocked.delete(projectId)
    }
  }

  private checkEditor(proof: Receipt | null) {
    const key = this.editor
    const selected = this.db
      .prepare(`SELECT a.selectedSessionId AS sessionId, p.id AS projectId
      FROM appState a JOIN projects p ON a.selectedProjectId=p.id
      WHERE a.selectedSessionId IS NOT NULL AND p.retiredAt IS NULL AND p.trustedIdentity IS NOT NULL`)
      .get()
    if (!proof) {
      if (selected) throw new DesktopError("stale")
      return
    }
    if (
      !key ||
      selected?.projectId !== key.projectId ||
      selected.sessionId !== key.sessionId ||
      proof.sessionId !== key.sessionId ||
      proof.workspaceId !== key.workspaceId ||
      proof.projectId !== key.projectId ||
      proof.generation !== key.generation ||
      this.index.draft(key).revision !== proof.revision
    )
      throw new DesktopError("stale")
  }

  async freeze() {
    this.requireFilesClosed()
    const key = this.editor
    if (!key) return
    if (this.pendingFlush || this.win.isDestroyed() || !this.win.isEnabled())
      throw new DesktopError("busy")
    const id = randomUUID()
    const { promise, resolve } = Promise.withResolvers<Receipt | null | false>()
    this.pendingFlush = { id, done: resolve }
    const timer = setTimeout(() => resolve(false), 10000)
    const thaw = () => {
      if (this.win.isDestroyed()) return
      this.win.setEnabled(true)
      if (!this.win.webContents.isDestroyed())
        this.win.webContents.send("chat:flush", { id, release: true })
    }
    try {
      this.win.setEnabled(false)
      this.win.webContents.send("chat:flush", { id, release: false })
      const proof = await promise
      if (proof === false || this.editor !== key) throw new DesktopError("busy")
      this.checkEditor(proof)
      return thaw
    } catch (error) {
      thaw()
      throw error
    } finally {
      clearTimeout(timer)
      this.pendingFlush = undefined
    }
  }

  async beforeClose(closeTerminals?: () => Promise<void>) {
    if (this.closing) throw new DesktopError("busy")
    this.closing = true
    let thaw: (() => void) | undefined
    const resume = () => {
      this.closing = false
      thaw?.()
    }
    try {
      thaw = await this.freeze()
      const entries = Array.from(this.openSessions.values())
      const active = entries.filter((s) => s.control.running)
      if (active.length) {
        const ko = this.korean()
        await confirm(this.win, ko, {
          title: ko ? "작업을 중단하고 종료할까요?" : "Stop active work and quit?",
          fields: active.map((s) => ({
            label: sessionName(s.original.title, ko),
            value: s.workspace.displayPath,
            code: true,
          })),
          notice: ko
            ? "전송을 멈추고 남은 대기 입력을 회수합니다. 확인하지 못한 요청은 자동으로 다시 보내지 않습니다."
            : "Stops work and recovers unused queued input. Unconfirmed requests are not resent automatically.",
          action: ko ? "중단 후 종료" : "Stop and quit",
          destructive: true,
        })
      }
      await closeTerminals?.()
      if (active.length) await this.stop(entries)
      await this.release()
      return resume
    } catch (error) {
      resume()
      throw error
    }
  }

  constructor(
    private readonly win: BrowserWindow,
    private readonly db: DatabaseSync,
    private readonly projects: Projects,
    private readonly runtime: Runtime,
    private readonly korean: () => boolean,
    private readonly userData: string,
  ) {
    this.recovery = new Recovery((content) => confirm(win, korean(), content), korean)
    win.once("closed", () => this.recovery.clear())
    this.index = new SessionIndex(db)
    this.requests = new Requests(db)
    this.notifications = new NotificationStore(db)
    this.trees = new Worktrees(db, projects)
    this.files = new Files(
      win,
      db,
      korean,
      (w, generation) => this.fileContext(w, generation),
      mutationHelper,
      userData,
    )
    const reset = () => this.resetSelections()
    win.on("close", () => {
      if (this.attempt && !this.attempt.attachmentId) this.attempt.cancelled = true
    })
    win.webContents.on("did-start-navigation", reset)
    win.webContents.on("render-process-gone", reset)
    win.webContents.once("destroyed", reset)
  }

  // Opening chat options and paging a just-finished turn may still be in flight
  // when the user picks another session. Never queue a write behind another write.
  private reads = new Set<Promise<unknown>>()
  private waiting = false
  private async observe<T>(read: () => Promise<T>, waitable = true) {
    if (this.waiting) throw new DesktopError("busy")
    if (!waitable) return read()
    const result = read()
    this.reads.add(result)
    try {
      return await result
    } finally {
      this.reads.delete(result)
    }
  }
  private async change<T>(run: () => Promise<T>) {
    this.requireFilesClosed()
    if (this.waiting || this.closing || this.blocked.size) throw new DesktopError("busy")
    if (this.reads.size) {
      this.waiting = true
      try {
        await Promise.allSettled(this.reads)
      } finally {
        this.waiting = false
      }
    }
    if (this.closing || this.blocked.size) throw new DesktopError("busy")
    this.requireFilesClosed()
    return this.runtime.exclusive(run)
  }

  private protection(s: Location, assertAccess: () => void) {
    assertAccess()
    const w = this.trees.require(s.projectId, s.workspaceId)
    const project = this.projects.require(s.projectId)
    const helper = mutationHelper()
    this.objects ??= new Objects(this.userData, helper)
    const root = inspectRoot(w.displayPath)
    return {
      projectId: s.projectId,
      workspaceId: s.workspaceId,
      db: this.db,
      objects: this.objects,
      helper,
      root,
      repository:
        w.kind === "worktree"
          ? inspectRoot(project.displayPath)
          : lstatSync(join(root.displayPath, ".git"), { throwIfNoEntry: false })
            ? root
            : undefined,
      assertAccess,
    }
  }

  private workspaceAccess({ projectId, workspaceId }: Location) {
    const { revision } = this.projects.require(projectId)
    return () => {
      const project = this.projects.require(projectId)
      if (
        this.closing ||
        this.blocked.has(projectId) ||
        this.win.isDestroyed() ||
        project.revision !== revision ||
        !this.db
          .prepare(`SELECT 1 FROM appState a LEFT JOIN sessions s ON a.selectedSessionId=s.id
       WHERE a.id=1 AND selectedProjectId=? AND CASE WHEN selectedSessionId IS NULL THEN ? ELSE s.workspaceId END=?`)
          .get(projectId, project.workspaceId, workspaceId)
      )
        throw new DesktopError("stale")
    }
  }

  private fileContext(target: Location, generation: string): WorkspaceContext {
    // 편집은 대화 프로세스가 아닌 선택한 작업 위치에 속한다. OMP가 끊겨도 입력을 보존한다.
    return {
      ...this.protection(target, this.workspaceAccess(target)),
      sessionId: null,
      generation,
    }
  }

  private workspaceReview<T>(
    s: Location,
    generation: string,
    run: (ctx: WorkspaceContext) => Promise<T>,
  ) {
    return this.runtime.exclusive(async () => {
      const { revision } = this.projects.require(s.projectId)
      const active = this.current
      const assertAccess = () => {
        const project = this.projects.require(s.projectId)
        if (
          this.win.isDestroyed() ||
          this.current !== active ||
          project.revision !== revision ||
          !this.db.prepare("SELECT 1 FROM appState WHERE selectedProjectId=?").get(s.projectId) ||
          (active?.workspaceId ?? project.workspaceId) !== s.workspaceId
        )
          throw new DesktopError("stale")
      }
      const ctx = { ...this.protection(s, assertAccess), sessionId: null, generation }
      const result = await run(ctx)
      assertAccess()
      return result
    })
  }

  private checkpoint<T>(s: RecoverySession, run: (ctx: Context) => Promise<T>) {
    return this.runtime.exclusive(async () => {
      const assertAccess = () => {
        const active = this.current
        if (
          !active ||
          active.sessionId !== s.sessionId ||
          active.projectId !== s.projectId ||
          active.workspaceId !== s.workspaceId ||
          active.generation !== s.generation ||
          this.win.isDestroyed() ||
          !this.db
            .prepare("SELECT 1 FROM appState WHERE selectedProjectId=? AND selectedSessionId=?")
            .get(s.projectId, s.sessionId)
        )
          throw new DesktopError("stale")
        this.saved(s)
      }
      const ctx: Context = {
        ...this.protection(s, assertAccess),
        sessionId: s.sessionId,
        generation: s.generation,
      }
      const result = await run(ctx)
      assertAccess()
      return result
    })
  }

  private gitReview<T>(link: GitLink, run: (ctx: OwnerContext) => Promise<T>) {
    if ("sessionId" in link) return this.checkpoint(link, run)
    if (this.current) throw new DesktopError("stale")
    return this.workspaceReview(link, randomUUID(), run)
  }

  private gitSource(ctx: OwnerContext) {
    return source(ctx, () => this.projects.require(ctx.projectId).revision)
  }

  private async selection(request: CodeRequest): Promise<CodeResult> {
    const { link, revision, operation } = request
    const owner = this.require(link)
    const access = this.workspaceAccess(link)
    const contents = this.win.webContents
    const frame = contents.mainFrame
    const url = frame.url
    let writing = false
    return this.checkpoint<CodeResult>(link, async (ctx) => {
      const pending = this.db.prepare(`SELECT 1 FROM requests WHERE sessionId=?
        UNION ALL SELECT 1 FROM runs WHERE sessionId=? AND endedAt IS NULL`)
      const current = () => {
        owner.control.usageOptions()
        access()
        assertScope(ctx)
        separate(ctx.root, ctx.objects.directory)
        if (
          this.current !== owner ||
          this.require(link) !== owner ||
          owner.workspace.displayPath !== ctx.root.displayPath ||
          contents.isDestroyed() ||
          contents !== this.win.webContents ||
          contents.mainFrame !== frame ||
          frame.url !== url
        )
          throw new DesktopError("stale")
        if (
          this.pendingFlush ||
          this.waiting ||
          this.sending.has(link.workspaceId) ||
          owner.control.busy ||
          pending.get(link.sessionId, link.sessionId)
        )
          throw new DesktopError("busy")
        return this.index.draft(link)
      }
      const prior = current()
      const last = this.attempt
      if (request.action === "check") {
        if (
          last?.operation !== operation ||
          last.owner !== owner ||
          last.frame !== frame ||
          last.revision !== revision
        )
          throw new DesktopError("stale")
        last.access()
        const { attachmentId } = last
        if (
          prior.revision !== revision + (attachmentId ? 1 : 0) ||
          hash("sha256", prior.body) !== last.digest
        )
          throw new DesktopError("conflict")
        return attachmentId
          ? { status: "appended", attachmentId, draft: prior }
          : { status: "unchanged" }
      }
      if (last?.operation === operation || prior.revision !== revision)
        throw new DesktopError("stale")
      const attempt: CodeAttempt = {
        owner,
        frame,
        access,
        operation,
        revision,
        digest: hash("sha256", prior.body),
      }
      this.attempt = attempt
      const { source, range, comment } = request
      const prove = () =>
        source.kind === "editor"
          ? this.files.selection({ ...link, ...source }, range)
          : this.changes.selection(this.gitSource(ctx), { ...source, link, range })
      const original = await prove()
      const unchanged = (code: typeof original) => {
        if (attempt.cancelled) throw new DesktopError("cancelled")
        if (
          code.path !== source.path ||
          code.startLine !== range.startLine ||
          code.startColumn !== range.startColumn ||
          code.endLine !== range.endLine ||
          code.endColumn !== range.endColumn
        )
          throw new DesktopError("stale")
        const draft = current()
        if (
          this.attempt !== attempt ||
          draft.revision !== revision ||
          draft.body !== prior.body ||
          code.text !== original.text
        )
          throw new DesktopError("conflict")
      }
      unchanged(original)
      shareable(original.path, comment)
      const body = appendComment(prior.body, request, original.text)
      checkInput(body)
      const ko = this.korean()
      await confirm(this.win, ko, {
        title: ko
          ? "코드와 의견을 채팅 초안에 추가할까요?"
          : "Add code and a comment to the chat draft?",
        fields: [
          ...this.toolFields(link, owner),
          {
            label:
              source.kind === "editor"
                ? ko
                  ? "편집기 · 줄:열"
                  : "Editor · line:column"
                : ko
                  ? "Git 변경 · 줄:열 (− 이전, + 이후)"
                  : "Git diff · line:column (− before, + after)",
            value: codeLocation(request),
            code: true,
          },
          { label: ko ? "저장할 초안 전체" : "Full draft to save", value: body, multiline: true },
        ],
        notice: ko
          ? "암호화된 편집본과 달리 채팅 초안은 이 기기에 일반 텍스트로 저장됩니다. 지금은 전송하지 않습니다. 초안을 수정하거나 지운 뒤 별도로 전송할 수 있습니다."
          : "Unlike encrypted file edits, the chat draft is stored locally as plain text. Nothing is sent now. You can edit or remove the text before sending separately.",
        action: ko ? "초안에 추가" : "Add to draft",
      })
      unchanged(original)
      const attachmentId = randomUUID()
      const digest = hash("sha256", body)
      unchanged(await prove())
      writing = true
      const saved = this.index.saveDraft(link, revision, body)
      if (saved.revision !== revision + 1 || saved.body !== body) throw new DesktopError("io")
      attempt.attachmentId = attachmentId
      attempt.digest = digest
      const draft = this.index.draft(link)
      if (draft.revision !== saved.revision || draft.body !== body) throw new DesktopError("io")
      return { status: "appended", attachmentId, draft }
    }).catch((error) => {
      // 저장을 시작한 뒤의 실패는 미저장으로 단정하지 않는다. 같은 시도만 다시 대조한다.
      if (writing) throw new DesktopError("io")
      throw error
    })
  }

  private usageSession(key: SessionKey) {
    const owner = this.require(key)
    const current = () => {
      if (
        this.current !== owner ||
        this.closing ||
        this.blocked.has(key.projectId) ||
        this.openSessions.get(key.sessionId) !== owner
      )
        throw new DesktopError("stale")
    }
    current()
    const choice = owner.control.usageOptions()
    return { owner, choice, current }
  }

  notificationSource(id: string, owner: SessionKey) {
    const source = this.require(owner)
    const item = this.notifications.detail(id)
    if (
      item.sessionId !== source.sessionId ||
      item.availability !== "active" ||
      item.readAt !== null ||
      this.closing ||
      this.blocked.has(source.projectId)
    )
      return
    if (item.targetKey && !source.control.pending(item.runId, item.targetKey)) return
    return { kind: item.kind, sessionId: item.sessionId, selected: source === this.current }
  }

  onNotifications?: (count: number, id: string, owner?: SessionKey) => void
  get unread() {
    return this.notifications.unread()
  }
  private changed(id: string, owner?: SessionKey) {
    if (this.win.isDestroyed() || this.win.webContents.isDestroyed()) return
    this.win.webContents.send("notifications:changed", id)
    this.onNotifications?.(this.unread, id, owner)
  }

  private async openNotice(id: string, editor: Receipt | null) {
    this.shown = undefined
    if (this.pendingFlush || this.closing) throw new DesktopError("busy")
    this.checkEditor(editor)
    const item = this.notifications.detail(id)
    const { availability, runId, targetKey, sessionId } = item
    const receipt = randomUUID()
    let opened: Snapshot | undefined
    const show = (status: NoticeDisplay["status"], messages?: NoticeDisplay["messages"]) => {
      const generation = opened?.generation
      this.shown = { id, receipt, generation, availability, request: status === "request" }
      const requestId = status === "request" ? (targetKey ?? undefined) : undefined
      return { opened, display: { id, receipt, generation, status, requestId, messages } }
    }
    if (availability !== "active") return show(availability)
    const pending = () =>
      targetKey && this.openSessions.get(sessionId)?.control.pending(runId, targetKey)
    if (targetKey && !pending()) return show("handled")
    const scope = { projectId: item.projectId, workspaceId: item.workspaceId, sessionId }
    opened = await this.open(scope, scope)
    if (targetKey) return show(pending() ? "request" : "handled")
    if (item.kind === "error") return show("error")
    if (!item.anchor) return show("unconfirmed")
    const current = this.require({ ...item, generation: opened.generation })
    let messages: NoticeDisplay["messages"]
    try {
      messages = await readResult(
        current.original,
        current.workspace.displayPath,
        current.agent,
        item.anchor,
      )
    } catch (error) {
      if (!(error instanceof RpcError || error instanceof DesktopError)) throw error
      return show("unconfirmed")
    }
    if (current !== this.current || current !== this.require(current))
      throw new DesktopError("stale")
    return messages.length ? show("result", messages) : show("unconfirmed")
  }

  private markShown(id: string, receipt: string) {
    const proof = this.shown
    if (!proof || proof.id !== id || proof.receipt !== receipt) throw new DesktopError("stale")
    const item = this.notifications.detail(id)
    if (item.availability !== proof.availability) throw new DesktopError("stale")
    if (proof.generation) {
      const link = this.require({ ...item, generation: proof.generation })
      if (
        link !== this.current ||
        (proof.request && (!item.targetKey || !link.control.pending(item.runId, item.targetKey)))
      )
        throw new DesktopError("stale")
    }
    this.notifications.acknowledge(id)
    this.shown = undefined
    this.changed(id)
    return null
  }

  recordedSettings(target: Location) {
    return this.readSettings(target, (cwd, fingerprint, readPath) => {
      const generation = this.current?.generation
      const check = () => {
        if (readPath() !== cwd || this.current?.generation !== generation)
          throw new DesktopError("stale")
      }
      return {
        records: readRecordedSettings(cwd, fingerprint),
        preview: (change: BooleanChange) => {
          check()
          const result = previewBoolean(cwd, fingerprint, change)
          check()
          return result
        },
      }
    })
  }

  settingRecord(target: Location, version: SettingVersion, id: string) {
    return this.readSettings(target, (cwd, fingerprint) =>
      readSettingRecord(cwd, fingerprint, version, id),
    )
  }

  private readSettings<T>(
    target: Location,
    read: (cwd: string, fingerprint: string, readPath: () => string) => T,
  ) {
    const assertAccess = this.workspaceAccess(target)
    const readPath = () => {
      assertAccess()
      return this.trees.require(target.projectId, target.workspaceId).displayPath
    }
    const cwd = readPath()
    const records = read(cwd, readProfile(cwd).fingerprint, readPath)
    if (readPath() !== cwd) throw new DesktopError("stale")
    return records
  }
  agentDefinitions(connection: () => string) {
    const active = this.current
    const state = this.db.prepare(
      "SELECT selectedProjectId,selectedSessionId FROM appState WHERE id=1",
    )
    return readDefinitions(mutationHelper(), () => {
      const row = state.get()
      const projectId = row?.selectedProjectId
      if (
        typeof projectId !== "string" ||
        this.closing ||
        this.blocked.has(projectId) ||
        this.win.isDestroyed()
      )
        throw new DesktopError("denied")
      if (
        active !== this.current ||
        (row?.selectedSessionId ?? undefined) !== active?.sessionId ||
        (active && active.projectId !== projectId)
      )
        throw new DesktopError("conflict")
      const project = this.projects.require(projectId)
      const { displayPath } = active ? this.trees.require(projectId, active.workspaceId) : project
      if (active && readProfile(displayPath).fingerprint !== active.fingerprint)
        throw new DesktopError("conflict")
      return {
        displayPath,
        identity: inspectRoot(displayPath).identity,
        connection: JSON.stringify([
          connection(),
          projectId,
          project.revision,
          active?.workspaceId,
          active?.sessionId,
          active?.generation,
        ]),
      }
    })
  }

  private writeRule(action: "apply" | "create", request: Application) {
    // 조회 완료를 기다리는 사이에 같은 비교로 두 번째 승인이 시작되지 않게 한다.
    if (this.reads.size || this.sending.size) throw new DesktopError("busy")
    this.requireIdle()
    return this.change(() => this.files.writeRule(action, request))
  }

  bind(handle: ReturnType<typeof bindWindow>) {
    this.files.bind(handle)
    const rejectRule = (request: Application) => this.files.rejectRule(request)
    handle(rulesApi.apply, (request) => this.writeRule("apply", request), rejectRule)
    handle(rulesApi.create, (request) => this.writeRule("create", request), rejectRule)
    handle(filesApi.selection, (input) => this.selection(input))
    handle(filesApi.review, (request) =>
      this.change(() =>
        this.files.review(request, ({ projectId, workspaceId }) =>
          this.trees.require(projectId, workspaceId),
        ),
      ),
    )
    handle(notificationApi.list, ({ cursor }) => this.notifications.inbox(cursor))
    handle(notificationApi.open, ({ id, editor }) => this.change(() => this.openNotice(id, editor)))
    handle(notificationApi.seen, ({ id, receipt }) => this.markShown(id, receipt))
    handle(recordedRolesApi, (key) => {
      const selected = this.db.prepare(`SELECT w.displayPath FROM appState a
        JOIN workspaces w ON w.projectId=a.selectedProjectId AND w.retiredAt IS NULL
        WHERE w.projectId=? AND w.id=? AND a.selectedSessionId=?`)
      const checkSelection = () => {
        const row = selected.get(key.projectId, key.workspaceId, key.sessionId)
        if (!row || row.displayPath !== this.current?.workspace.displayPath)
          throw new DesktopError("stale")
      }
      checkSelection()
      const { owner, choice, current } = this.usageSession(key)
      const roles = readRecordedRoles(owner.workspace.displayPath, owner.fingerprint, choice.models)
      if (owner.control.usageOptions() !== choice) throw new DesktopError("stale")
      current()
      checkSelection()
      return roles
    })
    handle(changesApi.list, ({ link }) =>
      this.gitReview(link, async (ctx) => {
        if (!ctx.repository) return { local: true as const }
        return this.changes.list(this.gitSource(ctx), link)
      }),
    )
    handle(changesApi.branches, (input) =>
      this.gitReview(input.link, (ctx) => this.changes.branches(this.gitSource(ctx), input)),
    )
    handle(changesApi.staged, (input) =>
      this.gitReview(input.link, (ctx) => this.changes.staged(this.gitSource(ctx), input)),
    )
    handle(changesApi.diff, (input) =>
      this.gitReview(input.link, (ctx) => this.changes.diff(this.gitSource(ctx), input)),
    )
    handle(changesApi.preview, (input) =>
      this.gitReview(input.link, (ctx) => this.changes.preview(this.gitSource(ctx), input)),
    )
    handle(usageApi.live, async (key) => {
      const { owner, choice, current } = this.usageSession(key)
      const value = await live(owner.rpc, owner.original, current)
      await owner.source.verify(owner.original)
      current()
      if (
        choice !== owner.control.usageOptions() ||
        choice.model.provider !== value.provider ||
        choice.model.id !== value.model ||
        (choice.thinking !== undefined && choice.thinking !== value.thinking)
      )
        throw new DesktopError("conflict")
      return value
    })
    handle(usageApi.report, (key) =>
      this.observe(async () => {
        const { owner, choice, current } = this.usageSession(key)
        const data = await report(
          this.db,
          owner.agent,
          new Set(choice.models.map((m) => m.provider)),
          current,
        )
        if (owner.control.usageOptions() !== choice) throw new DesktopError("stale")
        return data
      }),
    )
    handle(checkpointApi.pending, (s) =>
      this.workspaceReview(s, randomUUID(), async (ctx) => {
        const { interruptions } = await this.recovery.list(ctx)
        return { generation: ctx.generation, interruptions }
      }),
    )
    handle(checkpointApi.resolve, (s) =>
      this.workspaceReview(s, s.generation, (ctx) => this.recovery.acknowledge(ctx, s.id)),
    )
    handle(checkpointApi.list, (s) => this.checkpoint(s, (ctx) => this.recovery.list(ctx)))
    handle(checkpointApi.preview, (s) =>
      this.checkpoint(s, (ctx) => this.recovery.preview(ctx, s.sourceId)),
    )
    handle(checkpointApi.restore, (s) =>
      this.checkpoint(s, (ctx) => this.recovery.restore(ctx, s.previewId, s.changeIds)),
    )
    handle(checkpointApi.acknowledge, (s) =>
      this.checkpoint(s, (ctx) => this.recovery.acknowledge(ctx, s.id)),
    )
    handle(chatApi.view, (s) => {
      const { control } = this.require(s)
      return this.observe(() => control.view(), !control.busy)
    })
    handle(chatApi.choose, (s) => this.require(s).control.choose(s.model, s.thinking))
    handle(chatApi.send, (s) => this.submit(s, (owner) => owner.send(s), s.kind !== "prompt"))
    handle(chatApi.implement, (s) => this.submit(s, (owner) => owner.implement(s)))
    handle(chatApi.answer, async (s) => {
      await this.require(s).control.answer(s.runId, s.id, s.value)
      return null
    })
    handle(chatApi.forget, (s) => {
      this.require(s).control.forget()
      return null
    })
    handle(chatApi.editPlan, (s) => {
      this.require(s).control.editPlan(s.revision, s.proposal)
      return null
    })
    handle(chatApi.review, (s) => this.require(s).control.review(s.revision))
    handle(chatApi.cancelReview, (s) => {
      this.require(s).control.cancelReview(s.id)
      return null
    })
    handle(sessionApi.tools, (s) => this.change(() => this.switchTools(s, s.mode ?? undefined)))
    handle(chatApi.remove, (s) => this.require(s).control.remove(s.runId, s.id))
    handle(chatApi.stop, (s) => this.require(s).control.stop(s.runId))
    handle(chatApi.resolve, (s) => {
      const link = this.require(s)
      return link.control.resolve(s.id, s.action, s.revision, () => this.discard(link, s.id))
    })
    handle(chatApi.flushed, ({ id, ok, editor }) => {
      if (!this.pendingFlush || this.pendingFlush.id !== id) throw new DesktopError("stale")
      this.pendingFlush.done(ok ? editor : false)
      return null
    })
    handle(sessionApi.list, ({ projectId, folder, query }) =>
      this.index.list(projectId, folder, query).map((s) => {
        const owner = this.openSessions.get(s.sessionId)?.control
        return owner?.running ? { ...s, state: owner.status } : s
      }),
    )
    handle(sessionApi.create, (w) => this.change(() => this.open(w)))
    handle(sessionApi.open, (s) => this.change(() => this.open(s, s)))
    handle(sessionApi.edit, (e) => this.change(() => this.edit(e)))
    handle(sessionApi.draft, (s) => {
      this.trees.require(s.projectId, s.workspaceId)
      if (this.index.require(s).session.folder !== "active") throw new DesktopError("conflict")
      return this.index.saveDraft(s, s.revision, s.body)
    })
    handle(sessionApi.history, (s) =>
      this.observe(() =>
        this.runtime.exclusive(async () => {
          const current = this.require(s)
          if (s.cursor && s.cursor !== current.cursor) throw new DesktopError("stale")
          if (current.control.running) {
            if (!s.cursor) return current.page
            throw new DesktopError("busy")
          }
          const saved = this.saved(s)
          await this.check(current, saved)
          const page = await history(current.rpc, s.cursor)
          current.cursor = page.nextCursor
          if (!s.cursor) current.page = page
          return page
        }),
      ),
    )
    handle(sessionApi.status, async ({ projectId, workspaceId }) => {
      const git = await this.trees.status(projectId, workspaceId)
      this.trees.require(projectId, workspaceId)
      const worktrees = this.db
        .prepare(
          `SELECT id,displayPath FROM workspaces WHERE projectId=? AND kind='worktree' AND retiredAt IS NULL ORDER BY rowid DESC`,
        )
        .all(projectId)
        .map((row) => ({
          projectId,
          workspaceId: String(row.id),
          displayPath: String(row.displayPath),
          kind: "worktree" as const,
        }))
      return { git, pending: this.trees.pending(projectId), worktrees }
    })
    handle(sessionApi.worktree, (input) =>
      this.runtime.exclusive(async () => {
        const { projectId } = input
        const project = this.projects.require(projectId)
        const ko = this.korean()
        const creating = "branch" in input
        const consent = (target: string, branch: string, oid: string) =>
          confirm(this.win, ko, {
            title: creating
              ? ko
                ? "새 Worktree를 만들고 신뢰할까요?"
                : "Create and trust this Worktree?"
              : ko
                ? "남아 있는 Worktree를 확인하고 연결할까요?"
                : "Trust and reconnect this Worktree?",
            fields: [
              { label: ko ? "원본 경로" : "Source path", value: project.displayPath, code: true },
              { label: ko ? "대상 경로" : "Target path", value: target, code: true },
              { label: ko ? "브랜치" : "Branch", value: branch, code: true },
              { label: ko ? "시작 커밋" : "Starting commit", value: oid, code: true },
            ],
            notice: ko
              ? "체크아웃 필터, OMP 설정과 명령이 사용자 권한으로 실행될 수 있습니다. 접근은 새 폴더에 한정되지 않습니다."
              : "Checkout filters, OMP settings and commands can run as you. Access is not limited to the new folder.",
            action: creating
              ? ko
                ? "신뢰하고 만들기"
                : "Trust and create"
              : ko
                ? "신뢰하고 연결"
                : "Trust and connect",
          })
        return creating
          ? this.trees.create(projectId, input.branch, (target, oid) =>
              consent(target, input.branch, oid),
            )
          : this.trees.recover(projectId, input.intentId, consent)
      }),
    )
  }

  async release(projectId?: string) {
    this.requireIdle(projectId)
    for (const link of this.openSessions.values()) {
      if (!projectId || link.projectId === projectId) await this.runtime.finish(link.rpc)
    }
  }
  private exited(rpc: Rpc) {
    const link = Array.from(this.openSessions.values()).find((s) => s.rpc === rpc)
    if (!link) return
    const closing = link.control.disconnect()
    if (closing) {
      void closing.then(
        () => this.detached(link),
        () => {
          if (!this.win.isDestroyed())
            this.win.webContents.send("session:disconnected", link.control.key)
        },
      )
    } else this.detached(link)
  }
  private detached(link: Active) {
    if (this.openSessions.get(link.sessionId)?.rpc !== link.rpc) return
    this.openSessions.delete(link.sessionId)
    if (this.current === link) {
      this.resetSelections()
      this.recovery.clear()
      this.current = undefined
    }
    if (!this.win.isDestroyed()) this.win.webContents.send("session:disconnected", link.control.key)
  }

  private saved(s: Scope, restore?: Edit) {
    const { session, storeKey, ompSessionId } = this.index.require(s)
    if (
      restore
        ? session.folder === "active" || restore.revision !== session.revision
        : session.folder !== "active"
    )
      throw new DesktopError("stale")
    return { storeKey, ompSessionId, title: session.title }
  }

  private async check(link: Connection, saved: Original) {
    const { projectId, workspaceId, displayPath } = link.workspace
    this.trees.require(projectId, workspaceId)
    if (
      link.original.ompSessionId !== saved.ompSessionId ||
      link.original.storeKey !== saved.storeKey ||
      readProfile(displayPath).fingerprint !== link.fingerprint
    )
      throw new DesktopError("conflict")
    if (!("control" in link && link.control instanceof Chat && link.control.running))
      await checkRestricted(link.rpc, false, link.client.toolMode)
    await link.source.verify(saved)
  }

  private async connect(
    w: Location,
    s?: Scope,
    restore?: Edit,
    activation?: Activation,
  ): Promise<Connection> {
    const saved = s && this.saved(s, restore)
    const workspace = this.trees.require(w.projectId, w.workspaceId)
    const cached = s && this.openSessions.get(s.sessionId)
    if (saved && cached) {
      const link = cached
      try {
        await this.check(link, saved)
        return link
      } catch (error) {
        if (!link.control.busy) await this.runtime.finish(link.rpc)
        throw error
      }
    }
    const toolMode = activation ? activation.mode : s ? this.requests.tools(s) : undefined
    const seed = randomUUID()
    const { mode } = this.projects.require(w.projectId)
    const channel = new ToolChannel()
    let current: Chat | undefined
    const transport = await this.runtime.startSession(
      workspace.displayPath,
      mode,
      seed,
      (rpc) => this.exited(rpc),
      (frame) => {
        if (toolMode) channel.accept(frame, !!current?.listening)
        current?.event(frame)
      },
      toolMode,
    )
    const { rpc, agent } = transport
    channel.attach(rpc)
    try {
      const initial = toolMode ? "ask" : undefined
      await checkRestricted(rpc, false, initial)
      this.trees.require(w.projectId, w.workspaceId)
      const source = new SessionSource(rpc, workspace.displayPath, seed, agent)
      const original = await source.open(saved)
      if (toolMode) {
        const check = () => {
          this.trees.require(w.projectId, w.workspaceId)
          if (
            !transport.chat ||
            this.closing ||
            this.blocked.has(w.projectId) ||
            this.projects.require(w.projectId).mode !== mode ||
            !s ||
            this.requests.tools(s) !== (activation ? activation.prior : toolMode)
          )
            throw new DesktopError("stale")
          transport.chat.check()
        }
        await checkRestricted(rpc, false, "ask")
        await new Registry(rpc).select(toolMode, check)
      }
      const link = {
        ...transport,
        client: { request: rpc.request.bind(rpc), toolMode },
        source,
        workspace,
        original,
        mode,
        channel,
        listen(control: Chat) {
          current = control
        },
      }
      await this.check(link, original)
      return link
    } catch (error) {
      await this.runtime.finish(rpc)
      throw error
    }
  }

  private async open(
    w: Location,
    s?: Scope,
    restore?: Edit,
    activation?: Activation,
  ): Promise<Snapshot> {
    if (this.closing || this.blocked.has(w.projectId)) throw new DesktopError("busy")
    const existing = s && this.openSessions.get(s.sessionId)
    const link = await this.connect(w, s, restore, activation)
    try {
      const page = existing?.control.running ? existing.page : await history(link.rpc)
      // 새 작업 화면에서는 current가 비어도 이전 원본에 대한 점유는 남아 있다.
      for (const previous of this.openSessions.values()) {
        if (previous.rpc !== link.rpc && !previous.control.busy)
          await this.runtime.finish(previous.rpc)
      }
      const { projectId, workspaceId } = w
      this.trees.require(projectId, workspaceId)
      await link.source.verify(link.original)
      if (link.rpc.disconnected) throw new DesktopError("disconnected")
      // 복구가 끝나기 전에는 이전 선택과 보관 상태를 바꾸지 않는다.
      const makeControl = (sessionId: string) =>
        this.makeChat({ projectId, workspaceId, sessionId, generation: randomUUID() }, link)
      let control = existing?.control
      if (s && !control) {
        control = makeControl(s.sessionId)
        await control.reopen(
          this.requests
            .interrupted()
            .filter((x) => x.sessionId === s.sessionId)
            .map((x) => x.runId),
        )
        if (link.rpc.disconnected) throw new DesktopError("disconnected")
      }
      const { title, model, thinking } = link.original
      const session = restore
        ? this.index.edit(restore, title)
        : s
          ? this.index.selected(s, title)
          : this.index.add(projectId, workspaceId, link.original)
      if (!session) throw new DesktopError("stale")
      this.recovery.clear()
      control ??= makeControl(session.sessionId)
      const key = control.key
      if (activation) {
        if (existing || activation.prior !== this.requests.tools(key))
          throw new DesktopError("stale")
        this.requests.setToolMode(key, activation.mode)
      }
      this.resetSelections()
      this.current = { ...link, ...key, control, page, cursor: page.nextCursor }
      this.openSessions.set(key.sessionId, this.current)
      this.editor = key
      return {
        session: {
          ...session,
          state: existing?.control.running ? existing.control.status : session.state,
        },
        workspace: link.workspace,
        generation: key.generation,
        model,
        thinking,
        history: page,
        draft: this.index.draft(session),
      }
    } finally {
      if (!existing && this.current?.rpc !== link.rpc) await this.runtime.finish(link.rpc)
    }
  }

  private async edit(e: Edit) {
    const { session, ompSessionId, storeKey } = this.index.require(e)
    if (session.revision !== e.revision) throw new DesktopError("stale")
    if (e.action === "restore") return { opened: await this.open(e, e, e) }
    const owned = this.openSessions.get(e.sessionId)
    if (e.action !== "pin" && owned?.control.busy) throw new DesktopError("busy")
    if (e.action === "rename") {
      const link = await this.connect(e, e)
      const temporary = !owned
      try {
        const title = await link.source.rename(link.original, e.title)
        this.trees.require(e.projectId, e.workspaceId)
        const updated = this.index.edit({ ...e, title })
        link.original.title = title
        return { session: updated }
      } catch (error) {
        if (this.current === link && !(error instanceof RpcError && error.code === "invalid"))
          await this.runtime.finish(link.rpc)
        throw error
      } finally {
        if (temporary) await this.runtime.finish(link.rpc)
      }
    }
    if (e.action !== "pin" && owned) await this.runtime.finish(owned.rpc)
    if (e.action === "purge") {
      this.index.checkPurge(e, e.revision)
      const ko = this.korean()
      const path = this.db
        .prepare("SELECT displayPath FROM workspaces WHERE id=? AND projectId=?")
        .get(e.workspaceId, e.projectId)?.displayPath
      if (typeof path !== "string") throw new DesktopError("stale")
      await confirm(this.win, ko, {
        title: ko
          ? "휴지통에서 이 항목을 영구 삭제할까요?"
          : "Permanently remove this entry from Trash?",
        fields: [
          {
            label: ko ? "세션 이름" : "Session name",
            value: sessionName(session.title, ko),
          },
          { label: ko ? "작업 경로" : "Workspace path", value: path, code: true },
          { label: ko ? "세션 ID" : "Session ID", value: e.sessionId, code: true },
        ],
        notice: ko
          ? "Desktop 색인에서만 제거하며 되돌릴 수 없습니다. OMP 원본과 프로젝트 파일, Worktree, 체크포인트는 유지합니다."
          : "Only the Desktop index entry is removed. This cannot be undone. The OMP original, project files, Worktree and checkpoints remain.",
        action: ko ? "영구 삭제" : "Delete permanently",
        destructive: true,
      })
      await this.runtime.observe((rpc) =>
        new SessionSource(rpc, "", "").ensureFree({ title: session.title, ompSessionId, storeKey }),
      )
      this.index.checkPurge(e, e.revision)
    }
    return { session: this.index.edit(e) }
  }
}
