import { randomUUID } from "node:crypto"
import type { DatabaseSync, SQLOutputValue } from "node:sqlite"
import { type Edit, type Folder, type Scope, type Session, sessionSchema } from "../shared/session"
import { transaction } from "./database"
import { DesktopError } from "./ipc"
import type { Original } from "./omp/original"

const fields = `w.projectId, s.workspaceId, i.sessionId, w.kind, i.title, i.revision, i.pinned,
  CASE WHEN i.deletedAt IS NOT NULL THEN 'deleted' WHEN i.archivedAt IS NOT NULL THEN 'archived'
       ELSE 'active' END AS folder,
  COALESCE((SELECT CASE WHEN endedAt IS NOT NULL AND state IN ('completed','aborted','error')
                        THEN state ELSE 'unknown' END FROM runs WHERE sessionId = i.sessionId
            ORDER BY endedAt IS NULL DESC, startedAt DESC, rowid DESC LIMIT 1), 'idle') AS state`
const owners = `FROM sessionIndex i JOIN sessions s ON s.id = i.sessionId
  JOIN workspaces w ON w.id = s.workspaceId JOIN projects p ON p.id = w.projectId`
const scopeFilter = `WHERE p.id = ? AND w.id = ? AND i.sessionId = ?`

function entry(row: Record<string, SQLOutputValue>): Session {
  return sessionSchema.parse({ ...row, pinned: row.pinned === 1 })
}

export class SessionIndex {
  constructor(private readonly db: DatabaseSync) {}

  list(projectId: string | undefined, folder: Folder, query: string): Session[] {
    const rows = this.db
      .prepare(`SELECT ${fields} ${owners}
      WHERE folder = $folder AND ($project IS NULL OR p.id = $project)
      AND ($query = '' OR instr(lower(i.title), lower($query)) OR instr(lower(p.name), lower($query)))
      ORDER BY p.sortOrder, i.pinned DESC, i.lastOpenedAt DESC, i.sortOrder DESC`)
      .iterate({ $project: projectId ?? null, $folder: folder, $query: query.trim() })
    return Array.from(rows, entry)
  }

  require({ projectId, workspaceId, sessionId }: Scope) {
    const row = this.db
      .prepare(`SELECT ${fields}, i.storeKey, i.ompSessionId ${owners} ${scopeFilter}`)
      .get(projectId, workspaceId, sessionId)
    if (!row) throw new DesktopError("notFound")
    const { storeKey, ompSessionId, ...data } = row
    if (
      typeof storeKey !== "string" ||
      !storeKey ||
      typeof ompSessionId !== "string" ||
      !ompSessionId
    ) {
      throw new DesktopError("invalid")
    }
    return { session: entry(data), storeKey, ompSessionId }
  }

  draft({ projectId, workspaceId, sessionId }: Scope) {
    const row = this.db
      .prepare(`SELECT d.revision, d.body ${owners}
      LEFT JOIN recovery d ON d.sessionId = i.sessionId AND d.kind = 'composer' AND d.itemKey = 'input'
      ${scopeFilter}`)
      .get(projectId, workspaceId, sessionId)
    if (!row) throw new DesktopError("notFound")
    const { body, revision } = row
    if (revision === null) return { body: "", revision: 0 }
    if (
      typeof body !== "string" ||
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    ) {
      throw new DesktopError("invalid")
    }
    return { body, revision }
  }

  saveDraft({ projectId, workspaceId, sessionId }: Scope, revision: number, body: string) {
    const next = revision + 1
    if (!Number.isSafeInteger(next) || !body.isWellFormed()) throw new DesktopError("invalid")
    return transaction(this.db, () => {
      if (
        !this.db.prepare(`SELECT 1 ${owners} ${scopeFilter}`).get(projectId, workspaceId, sessionId)
      ) {
        throw new DesktopError("notFound")
      }
      const result =
        revision === 0
          ? this.db
              .prepare(`INSERT INTO recovery(sessionId, kind, itemKey, revision, body, updatedAt)
            VALUES (?, 'composer', 'input', 1, ?, ?) ON CONFLICT DO NOTHING`)
              .run(sessionId, body, Date.now())
          : this.db
              .prepare(`UPDATE recovery SET revision = ?, body = ?, updatedAt = ?
            WHERE sessionId = ? AND kind = 'composer' AND itemKey = 'input' AND revision = ?`)
              .run(next, body, Date.now(), sessionId, revision)
      if (!result.changes) throw new DesktopError("stale")
      return { body, revision: next }
    })
  }

  selected(scope: Scope, title: string): Session {
    return transaction(this.db, () => {
      const { session } = this.require(scope)
      if (session.folder !== "active") throw new DesktopError("invalid")
      return this.reopen(session, title)
    })
  }

  private reopen(session: Session, title: string) {
    this.db
      .prepare(`UPDATE sessionIndex SET title = ?, lastOpenedAt = ?, archivedAt = NULL, deletedAt = NULL,
      sortOrder = (SELECT MAX(sortOrder) + 1 FROM sessionIndex), revision = revision + 1
      WHERE sessionId = ?`)
      .run(title, Date.now(), session.sessionId)
    this.select(session)
    return this.require(session).session
  }

  private checked(scope: Scope, revision: number) {
    const { session } = this.require(scope)
    if (session.revision !== revision) throw new DesktopError("stale")
    return session
  }

  private requireIdle(session: Session) {
    if (
      this.db
        .prepare("SELECT 1 FROM runs WHERE sessionId=? AND endedAt IS NULL")
        .get(session.sessionId) ||
      this.db
        .prepare(`SELECT 1 FROM runs r
      JOIN checkpoints c ON c.runId = r.id JOIN restores x ON x.checkpointId = c.id
      LEFT JOIN restoreItems f ON f.restoreId = x.id
      WHERE r.sessionId = ? AND (x.state NOT IN ('completed', 'cancelled')
        OR f.state NOT IN ('completed', 'cancelled', 'applied'))
      UNION ALL SELECT 1 FROM mutations WHERE sessionId = ? AND state NOT IN ('completed', 'cancelled')`)
        .get(session.sessionId, session.sessionId)
    ) {
      throw new DesktopError("busy")
    }
  }

  checkPurge(scope: Scope, revision: number): void {
    const session = this.checked(scope, revision)
    if (session.folder !== "deleted") throw new DesktopError("invalid")
    this.requireIdle(session)
    if (
      this.db
        .prepare(`SELECT 1 FROM recovery WHERE sessionId = ?
      AND NOT (kind = 'composer' AND itemKey = 'input' AND body = '')
      UNION ALL SELECT 1 FROM requests WHERE sessionId = ?`)
        .get(session.sessionId, session.sessionId)
    ) {
      throw new DesktopError("conflict")
    }
  }

  edit(e: Edit, restoredTitle?: string): Session | undefined {
    return transaction(this.db, () => {
      if (e.action === "purge") {
        this.checkPurge(e, e.revision)
        this.db.prepare("DELETE FROM sessionIndex WHERE sessionId = ?").run(e.sessionId)
        return
      }
      const session = this.checked(e, e.revision)
      if (e.action === "restore") {
        if (session.folder === "active") throw new DesktopError("invalid")
        return this.reopen(session, restoredTitle ?? session.title)
      }
      if (
        session.folder !== "active" &&
        !(session.folder === "archived" && e.action === "delete")
      ) {
        throw new DesktopError("invalid")
      }
      if (e.action === "archive" || e.action === "delete") {
        this.requireIdle(session)
        const now = Date.now()
        this.db
          .prepare(`UPDATE sessionIndex SET archivedAt = ?, deletedAt = ?, revision = revision + 1
          WHERE sessionId = ?`)
          .run(e.action === "archive" ? now : null, e.action === "delete" ? now : null, e.sessionId)
        this.db
          .prepare("UPDATE appState SET selectedSessionId = NULL WHERE selectedSessionId = ?")
          .run(e.sessionId)
      } else if (e.action === "rename") {
        this.db
          .prepare("UPDATE sessionIndex SET title = ?, revision = revision + 1 WHERE sessionId = ?")
          .run(e.title, e.sessionId)
      } else if (e.action === "pin") {
        this.db
          .prepare(
            "UPDATE sessionIndex SET pinned = ?, revision = revision + 1 WHERE sessionId = ?",
          )
          .run(Number(e.pinned), e.sessionId)
      } else {
        throw new DesktopError("invalid")
      }
      return this.require(e).session
    })
  }

  private select({ projectId, sessionId }: Scope) {
    this.db
      .prepare("UPDATE appState SET selectedProjectId = ?, selectedSessionId = ? WHERE id = 1")
      .run(projectId, sessionId)
  }

  add(projectId: string, workspaceId: string, original: Original): Session {
    return transaction(this.db, () => {
      const sessionId = randomUUID()
      const result = this.db
        .prepare(`INSERT INTO sessions(id, workspaceId)
        SELECT ?, id FROM workspaces WHERE id = ? AND projectId = ?`)
        .run(sessionId, workspaceId, projectId)
      if (!result.changes) throw new DesktopError("notFound")
      this.db
        .prepare(`INSERT INTO sessionIndex(sessionId, storeKey, ompSessionId, title, pinned, sortOrder, lastOpenedAt)
        SELECT ?, ?, ?, ?, 0, COALESCE(MAX(sortOrder), 0) + 1, ? FROM sessionIndex`)
        .run(sessionId, original.storeKey, original.ompSessionId, original.title, Date.now())
      const { session } = this.require({ projectId, workspaceId, sessionId })
      this.select(session)
      return session
    })
  }
}
