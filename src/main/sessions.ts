import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { app, type BrowserWindow } from "electron"
import { checkpointApi, type RecoverySession } from "../shared/recovery"
import { type Edit, type Scope, type Snapshot, sessionApi, type Workspace } from "../shared/session"
import { confirm } from "./dialogs"
import { type bindWindow, DesktopError } from "./ipc"
import { history } from "./omp/history"
import { type Original, SessionSource } from "./omp/original"
import { readProfile } from "./omp/profile"
import { type Rpc, RpcError } from "./omp/rpc"
import { inspectRoot } from "./paths"
import type { Projects } from "./projects"
import { Objects } from "./protection/objects"
import type { Context } from "./protection/records"
import { Recovery } from "./protection/recovery"
import { checkRestricted, type Runtime } from "./runtime"
import { SessionIndex } from "./session-index"
import { Worktrees } from "./worktrees"

declare const __MUTATION_SHA256__: string
type Location = Pick<Workspace, "projectId" | "workspaceId">
type Connection = {
  rpc: Rpc
  source: SessionSource
  workspace: Workspace
  original: Awaited<ReturnType<SessionSource["open"]>>
  fingerprint: string
}
type Active = Connection & Scope & { generation: string; cursor?: string }

export class Sessions {
  private readonly index: SessionIndex
  private readonly trees: Worktrees
  private current?: Active
  private readonly recovery: Recovery
  private objects?: Objects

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
    this.trees = new Worktrees(db, projects)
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
      assertAccess()
      const w = this.trees.require(s.projectId, s.workspaceId)
      const project = this.projects.require(s.projectId)
      this.objects ??= new Objects(this.userData)
      const ctx: Context = {
        projectId: s.projectId,
        workspaceId: s.workspaceId,
        sessionId: s.sessionId,
        generation: s.generation,
        db: this.db,
        objects: this.objects,
        helper: {
          path: join(
            app.isPackaged ? process.resourcesPath : __dirname,
            "protection",
            "mutation.exe",
          ),
          sha256: __MUTATION_SHA256__,
        },
        root: inspectRoot(w.displayPath),
        repository: w.kind === "local" ? undefined : inspectRoot(project.displayPath),
        assertAccess,
      }
      const result = await run(ctx)
      assertAccess()
      return result
    })
  }

  bind(handle: ReturnType<typeof bindWindow>) {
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
    handle(sessionApi.list, ({ projectId, folder, query }) =>
      this.index.list(projectId, folder, query),
    )
    handle(sessionApi.create, (w) => this.runtime.exclusive(() => this.open(w)))
    handle(sessionApi.open, (s) => this.runtime.exclusive(() => this.open(s, s)))
    handle(sessionApi.edit, (e) => this.runtime.exclusive(() => this.edit(e)))
    handle(sessionApi.draft, (s) => {
      this.trees.require(s.projectId, s.workspaceId)
      if (this.index.require(s).session.folder !== "active") throw new DesktopError("conflict")
      return this.index.saveDraft(s, s.revision, s.body)
    })
    handle(sessionApi.history, (s) =>
      this.runtime.exclusive(async () => {
        const current = this.current
        if (
          !current ||
          s.generation !== current.generation ||
          s.sessionId !== current.sessionId ||
          (s.cursor && s.cursor !== current.cursor)
        )
          throw new DesktopError("stale")
        const saved = this.saved(s)
        await this.check(current, saved)
        const page = await history(current.rpc, s.cursor)
        current.cursor = page.nextCursor
        return page
      }),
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
    const current = this.current
    if (current && (!projectId || current.projectId === projectId))
      await this.runtime.finish(current.rpc)
  }

  private exited(rpc: Rpc) {
    if (this.current?.rpc !== rpc) return
    const { projectId, workspaceId, sessionId, generation } = this.current
    this.recovery.clear()
    this.current = undefined
    if (!this.win.isDestroyed())
      this.win.webContents.send("session:disconnected", {
        projectId,
        workspaceId,
        sessionId,
        generation,
      })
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
    await checkRestricted(link.rpc)
    await link.source.verify(saved)
  }

  private async connect(w: Location, s?: Scope, restore?: Edit): Promise<Connection> {
    const saved = s && this.saved(s, restore)
    const workspace = this.trees.require(w.projectId, w.workspaceId)
    if (saved && this.current && this.current.sessionId === s?.sessionId) {
      const link = this.current
      try {
        await this.check(link, saved)
        return link
      } catch (error) {
        await this.runtime.finish(link.rpc)
        throw error
      }
    }
    const seed = randomUUID()
    const { mode } = this.projects.require(w.projectId)
    const { rpc, fingerprint, agent } = await this.runtime.startSession(
      workspace.displayPath,
      mode,
      seed,
      (rpc) => this.exited(rpc),
    )
    try {
      await checkRestricted(rpc)
      this.trees.require(w.projectId, w.workspaceId)
      const source = new SessionSource(rpc, workspace.displayPath, seed, agent)
      const original = await source.open(saved)
      const link = { rpc, source, workspace, original, fingerprint }
      await this.check(link, original)
      return link
    } catch (error) {
      await this.runtime.finish(rpc)
      throw error
    }
  }

  private async open(w: Location, s?: Scope, restore?: Edit): Promise<Snapshot> {
    const link = await this.connect(w, s, restore)
    try {
      const page = await history(link.rpc)
      if (this.current && link !== this.current) await this.release()
      const { projectId, workspaceId } = w
      this.trees.require(projectId, workspaceId)
      await link.source.verify(link.original)
      const { title, model, thinking } = link.original
      const session = restore
        ? this.index.edit(restore, title)
        : s
          ? this.index.selected(s, title)
          : this.index.add(projectId, workspaceId, link.original)
      if (!session) throw new DesktopError("stale")
      const draft = this.index.draft(session)
      const generation = randomUUID()
      this.recovery.clear()
      this.current = {
        ...link,
        projectId,
        workspaceId,
        sessionId: session.sessionId,
        generation,
        cursor: page.nextCursor,
      }
      return {
        session,
        workspace: link.workspace,
        generation,
        model,
        thinking,
        history: page,
        draft,
      }
    } finally {
      if (this.current?.rpc !== link.rpc) await this.runtime.finish(link.rpc)
    }
  }

  private async edit(e: Edit) {
    const { session, ompSessionId, storeKey } = this.index.require(e)
    if (session.revision !== e.revision) throw new DesktopError("stale")
    if (e.action === "restore") return { opened: await this.open(e, e, e) }
    if (e.action === "rename") {
      const link = await this.connect(e, e)
      const temporary = link !== this.current
      try {
        const title = await link.source.rename(link.original, e.title)
        this.trees.require(e.projectId, e.workspaceId)
        const updated = this.index.edit({ ...e, title })
        link.original.title = title
        return { session: updated }
      } catch (error) {
        if (this.current === link && !(error instanceof RpcError && error.code === "invalid"))
          await this.release()
        throw error
      } finally {
        if (temporary) await this.runtime.finish(link.rpc)
      }
    }
    if (e.action !== "pin" && this.current?.sessionId === e.sessionId) await this.release()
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
            value: session.title || (ko ? "새 세션" : "New session"),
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
