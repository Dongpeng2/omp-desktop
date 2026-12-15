import { hash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import type { ModelChoice, SessionKey } from "../shared/chat"
import { type Delivery, type Draft, type Finish, type Held, held } from "../shared/chat"
import type { ApprovalMode } from "../shared/runtime"
import { type Scope, scopeSchema } from "../shared/session"
import { transaction } from "./database"
import { DesktopError } from "./ipc"
import { NotificationStore, type ResultAnchor } from "./notifications/store"
import type { JournalBoundary } from "./omp/original"
import { SessionIndex } from "./session-index"
import type { ToolMode } from "./tools/registry"

type Consent = {
  id: string
  revision: number
  model: ModelChoice
  thinking?: string
  mode: ApprovalMode
}
type Authorization = Consent & {
  generation: string
  requestId: string
  draftRevision: number
  digest: string
}
type Request = Draft & { id: string; runId: string; kind: Delivery; anchor: string }
const record = held.extend({ anchor: z.string(), revision: z.int().positive() })
const interrupted = scopeSchema.extend({ runId: z.uuid() })

export class Requests {
  private readonly index: SessionIndex

  constructor(private readonly db: DatabaseSync) {
    this.index = new SessionIndex(db)
  }

  private active(sessionId: string) {
    return this.db
      .prepare("SELECT id, state FROM runs WHERE sessionId = ? AND endedAt IS NULL")
      .get(sessionId)
  }

  private toolState(s: Scope) {
    this.index.require(s)
    return this.db
      .prepare("SELECT mode, approval FROM toolSessions WHERE sessionId=?")
      .get(s.sessionId)
  }

  tools(s: Scope): ToolMode | undefined {
    const mode = this.toolState(s)?.mode
    if (mode == null) return
    if (mode !== "plan" && mode !== "implement") throw new DesktopError("conflict")
    return mode
  }

  setToolMode(s: Scope, mode?: ToolMode) {
    transaction(this.db, () => {
      if (this.active(s.sessionId) || this.held(s).length) throw new DesktopError("busy")
      if (this.tools(s) === "plan" && mode !== "plan") throw new DesktopError("denied")
      this.db
        .prepare(`INSERT INTO toolSessions(sessionId,mode) VALUES(?,?)
        ON CONFLICT(sessionId) DO UPDATE SET mode=excluded.mode,approval=NULL`)
        .run(s.sessionId, mode ?? null)
    })
  }

  resetApproval(s: Scope) {
    if (this.active(s.sessionId)) throw new DesktopError("busy")
    if (this.toolState(s)?.approval != null)
      this.db.prepare("UPDATE toolSessions SET approval=NULL WHERE sessionId=?").run(s.sessionId)
  }

  approve(s: SessionKey, review: Consent & { text: string }, requestId: string, revision: number) {
    return transaction(this.db, () => {
      if (this.active(s.sessionId) || this.held(s).length) throw new DesktopError("busy")
      const draft = this.index.draft(s)
      if (draft.revision !== revision || draft.body) throw new DesktopError("stale")
      const { text, ...consent } = review
      const saved = this.replaceInput(s, revision, text)
      const proof: Authorization = {
        ...consent,
        requestId,
        draftRevision: saved.revision,
        generation: s.generation,
        digest: hash("sha256", text),
      }
      const result = this.db
        .prepare(`UPDATE toolSessions SET approval=?
        WHERE sessionId=? AND mode='plan' AND approval IS NULL`)
        .run(JSON.stringify(proof), s.sessionId)
      if (!result.changes) throw new DesktopError("denied")
      return proof
    })
  }

  private authorize(
    s: Scope,
    request: { id: string; body: string; revision: number },
    approved?: Authorization,
  ) {
    const current = this.toolState(s)
    if (approved) {
      if (
        current?.mode !== "plan" ||
        approved.requestId !== request.id ||
        approved.draftRevision !== request.revision ||
        current.approval !== JSON.stringify(approved) ||
        approved.digest !== hash("sha256", request.body)
      )
        throw new DesktopError("denied")
    } else if (current?.approval != null) throw new DesktopError("denied")
    return current?.mode ?? undefined
  }

  prepare(s: Scope, input: Request, mode?: ToolMode, approved?: Authorization): void {
    const { id, runId, kind, revision, body, anchor } = input
    transaction(this.db, () => {
      if (!body.trim() || this.index.require(s).session.folder !== "active")
        throw new DesktopError("invalid")
      const draft = this.index.draft(s)
      if (draft.revision !== revision || draft.body !== body) throw new DesktopError("stale")
      const activeMode = this.authorize(s, input, approved)
      if (approved ? mode !== "implement" || kind !== "prompt" : activeMode !== mode)
        throw new DesktopError("denied")
      const active = this.active(s.sessionId)
      if (kind === "prompt") {
        if (active) throw new DesktopError("busy")
        const run = this.db
          .prepare(`INSERT INTO runs(id, sessionId, state, startedAt)
          VALUES (?, ?, 'running', ?) ON CONFLICT DO NOTHING`)
          .run(runId, s.sessionId, Date.now())
        if (!run.changes) throw new DesktopError("conflict")
      } else if (active?.id !== runId || active.state !== "running") {
        throw new DesktopError("stale")
      }
      const request = this.db
        .prepare(`INSERT INTO requests(id, sessionId, runId, kind, revision, body, anchor)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
        .run(id, s.sessionId, runId, kind, revision, body, anchor)
      if (!request.changes) throw new DesktopError("conflict")
    })
  }

  ack(s: Scope, id: string, approved?: Authorization): Draft {
    return transaction(this.db, () => {
      const draft = this.index.draft(s)
      const request = this.db
        .prepare("SELECT revision, body, reason FROM requests WHERE sessionId = ? AND id = ?")
        .get(s.sessionId, id)
      if (!request) throw new DesktopError("notFound")
      if (typeof request.revision !== "number" || typeof request.body !== "string")
        throw new DesktopError("conflict")
      this.authorize(s, { id, revision: request.revision, body: request.body }, approved)
      if (approved) {
        if (request.reason !== null || !this.active(s.sessionId)) throw new DesktopError("stale")
        this.db
          .prepare("UPDATE toolSessions SET mode='implement',approval=NULL WHERE sessionId=?")
          .run(s.sessionId)
      }
      if (
        request.reason !== null ||
        draft.revision !== request.revision ||
        draft.body !== request.body
      )
        return draft
      return this.replaceInput(s, draft.revision, "")
    })
  }

  private replaceInput(s: Scope, revision: number, body: string): Draft {
    if (!Number.isSafeInteger(revision + 1)) throw new DesktopError("invalid")
    const saved = this.db
      .prepare(`UPDATE recovery SET body = ?, revision = revision + 1, updatedAt = ?
      WHERE sessionId = ? AND kind = 'composer' AND itemKey = 'input' AND revision = ?`)
      .run(body, Date.now(), s.sessionId, revision)
    if (!saved.changes) throw new DesktopError("stale")
    return { body, revision: revision + 1 }
  }

  hold(s: Scope, id: string, reason: Held["reason"]): void {
    transaction(this.db, () => {
      this.index.require(s)
      const result = this.db
        .prepare(`UPDATE requests SET reason = COALESCE(NULLIF(reason, 'unknown'), ?)
        WHERE sessionId = ? AND id = ? AND EXISTS (SELECT 1 FROM runs WHERE id = requests.runId AND endedAt IS NULL)`)
        .run(reason, s.sessionId, id)
      if (!result.changes) throw new DesktopError("notFound")
    })
  }

  held(s: Scope): Held[] {
    this.index.require(s)
    const rows = this.db
      .prepare(`SELECT id, runId, kind, body, reason FROM requests
      WHERE sessionId = ? AND reason IS NOT NULL ORDER BY rowid`)
      .iterate(s.sessionId)
    return Array.from(rows, (row) => held.parse(row))
  }

  record(s: Scope, id: string) {
    this.index.require(s)
    const row = this.db
      .prepare(`SELECT id, runId, kind, body, COALESCE(reason, 'unknown') AS reason, anchor, revision
      FROM requests WHERE sessionId = ? AND id = ?`)
      .get(s.sessionId, id)
    if (!row) throw new DesktopError("notFound")
    return record.parse(row)
  }

  boundary(s: Scope): JournalBoundary | undefined {
    this.index.require(s)
    const row = this.db
      .prepare(
        "SELECT boundary AS offset,digest AS hash FROM toolSessions WHERE sessionId=? AND boundary IS NOT NULL",
      )
      .get(s.sessionId)
    if (!row) return
    if (
      typeof row.offset !== "number" ||
      !Number.isSafeInteger(row.offset) ||
      typeof row.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(row.hash)
    )
      throw new DesktopError("conflict")
    return { offset: row.offset, hash: row.hash }
  }

  notify(s: Scope, runId: string, kind: "approval" | "question", targetKey: string) {
    return transaction(this.db, () => {
      this.index.require(s)
      return new NotificationStore(this.db).insert({
        sessionId: s.sessionId,
        runId,
        kind,
        targetKey,
      })
    })
  }

  finish(
    s: Scope,
    runId: string,
    state: Finish | "unknown",
    verifiedIds: readonly string[],
    proof?: JournalBoundary,
    notice?: { anchor?: ResultAnchor },
  ) {
    return transaction(this.db, () => {
      this.index.require(s)
      const endedAt = Date.now()
      const run = this.db
        .prepare(`UPDATE runs SET state = ?, endedAt = ?
        WHERE sessionId = ? AND id = ? AND endedAt IS NULL`)
        .run(state, endedAt, s.sessionId, runId)
      if (!run.changes) throw new DesktopError("stale")
      if (verifiedIds.length) {
        const remove =
          this.db.prepare(`DELETE FROM requests WHERE sessionId = ? AND runId = ? AND id = ?
          AND (reason IS NULL OR reason = 'unknown')`)
        for (const id of verifiedIds) {
          const removed = remove.run(s.sessionId, runId, id)
          if ((proof || notice?.anchor) && !removed.changes) throw new DesktopError("conflict")
        }
      }
      if (proof) {
        if (
          !verifiedIds.length ||
          state !== "completed" ||
          !this.db
            .prepare(
              `UPDATE toolSessions SET boundary=?,digest=? WHERE sessionId=? AND mode IS NOT NULL`,
            )
            .run(proof.offset, proof.hash, s.sessionId).changes
        )
          throw new DesktopError("conflict")
      }
      this.db
        .prepare(`UPDATE requests SET reason = 'unknown'
        WHERE sessionId = ? AND runId = ? AND reason IS NULL`)
        .run(s.sessionId, runId)
      if (!notice || (state !== "completed" && state !== "error")) return
      if (notice.anchor && (!verifiedIds.length || state !== "completed"))
        throw new DesktopError("conflict")
      const source = { sessionId: s.sessionId, runId, endedAt }
      return new NotificationStore(this.db).insert(
        state === "completed"
          ? { ...source, kind: state, anchor: notice.anchor }
          : { ...source, kind: state },
      )
    })
  }

  resolve(s: Scope, id: string, action: "take" | "discard", revision: number): Draft {
    return transaction(this.db, () => {
      const draft = this.index.draft(s)
      if (this.active(s.sessionId)) throw new DesktopError("busy")
      if (draft.revision !== revision) throw new DesktopError("stale")
      if (action === "take" && draft.body !== "") throw new DesktopError("conflict")
      const item = this.db
        .prepare(`DELETE FROM requests
        WHERE sessionId = ? AND id = ? AND reason IS NOT NULL RETURNING body`)
        .get(s.sessionId, id)
      if (!item) throw new DesktopError("notFound")
      if (action === "discard") return draft
      return this.replaceInput(s, revision, held.shape.body.parse(item.body))
    })
  }

  interrupted(): (Scope & { runId: string })[] {
    const rows = this.db
      .prepare(`SELECT w.projectId, s.workspaceId, r.sessionId, r.id AS runId
      FROM runs r JOIN sessions s ON s.id = r.sessionId JOIN workspaces w ON w.id = s.workspaceId
      WHERE r.endedAt IS NULL`)
      .iterate()
    return Array.from(rows, (row) => interrupted.parse(row))
  }
}
