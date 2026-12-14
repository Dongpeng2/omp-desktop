import { randomUUID } from "node:crypto"
import { basename } from "node:path"
import type { DatabaseSync, SQLOutputValue } from "node:sqlite"
import { type ApprovalMode, approvalMode, type Project, projectSchema } from "../shared/runtime"
import { transaction } from "./database"
import { DesktopError } from "./ipc"
import { inspectRoot, type Root } from "./paths"

const active = `SELECT p.id AS projectId, w.id AS workspaceId, p.name, p.displayPath,
  p.approvalMode AS mode, p.revision, w.identity, p.rootKey, p.trustedIdentity
  FROM projects p JOIN workspaces w ON w.projectId = p.id AND w.kind = 'local'
  AND w.rootKey = p.rootKey AND w.displayPath = p.displayPath
  WHERE p.retiredAt IS NULL AND w.retiredAt IS NULL`

type Row = Record<string, SQLOutputValue>

function project(row: Row, inspected?: Root): Project {
  const { identity, rootKey, trustedIdentity, ...data } = row
  const current = projectSchema.parse({ ...data, trusted: trustedIdentity === identity })
  if (current.trusted) {
    try {
      const root = inspected ?? inspectRoot(current.displayPath)
      current.trusted = root.rootKey === rootKey && root.identity === identity
    } catch (error) {
      if (!(error instanceof DesktopError)) throw error
      current.trusted = false
    }
  }
  return current
}

export class Projects {
  private readonly candidates = new Map<string, { path: string; root: Root; previous?: Row }>()

  constructor(private readonly db: DatabaseSync) {}

  list(): Project[] {
    return this.db
      .prepare(`${active} ORDER BY p.sortOrder`)
      .all()
      .map((row) => project(row))
  }

  private byRoot(rootKey: string) {
    return this.db.prepare(`${active} AND p.rootKey = ?`).get(rootKey)
  }

  candidate(path: string): { candidateId: string; displayPath: string; known?: Project } {
    const root = inspectRoot(path)
    const candidateId = randomUUID()
    const previous = this.byRoot(root.rootKey)
    const known = previous?.identity === root.identity ? project(previous, root) : undefined
    this.candidates.set(candidateId, { path, root, previous })
    return { candidateId, displayPath: root.displayPath, known }
  }

  cancel(candidateId: string): void {
    this.candidates.delete(candidateId)
  }

  accept(candidateId: string): Project {
    const candidate = this.candidates.get(candidateId)
    if (!candidate) throw new DesktopError("stale")
    this.cancel(candidateId)
    return transaction(this.db, () => {
      const root = inspectRoot(candidate.path)
      const { displayPath, rootKey, identity } = root
      if (displayPath !== candidate.root.displayPath || identity !== candidate.root.identity) {
        throw new DesktopError("stale")
      }
      const current = this.byRoot(rootKey)
      if (
        current?.projectId !== candidate.previous?.projectId ||
        current?.workspaceId !== candidate.previous?.workspaceId ||
        current?.revision !== candidate.previous?.revision
      ) {
        throw new DesktopError("stale")
      }
      if (current) {
        const known = project(current, root)
        if (current.identity === identity) {
          if (known.trusted) return known
          this.db
            .prepare(
              "UPDATE projects SET trustedIdentity = ?, revision = revision + 1 WHERE id = ?",
            )
            .run(identity, known.projectId)
          return this.require(known.projectId)
        }
        const now = Date.now()
        this.db
          .prepare("UPDATE workspaces SET retiredAt = ? WHERE projectId = ? AND retiredAt IS NULL")
          .run(now, known.projectId)
        this.db
          .prepare(`UPDATE projects SET retiredAt = ?, trustedIdentity = NULL,
          revision = revision + 1 WHERE id = ?`)
          .run(now, known.projectId)
      }
      const projectId = randomUUID()
      this.db
        .prepare(`INSERT INTO projects(id, rootKey, displayPath, name, trustedIdentity, sortOrder)
        SELECT ?, ?, ?, ?, ?, COALESCE(MAX(sortOrder), 0) + 1 FROM projects`)
        .run(projectId, rootKey, displayPath, basename(displayPath) || displayPath, identity)
      this.db
        .prepare(`INSERT INTO workspaces(id, projectId, kind, rootKey, displayPath, identity)
        VALUES(?, ?, 'local', ?, ?, ?)`)
        .run(randomUUID(), projectId, rootKey, displayPath, identity)
      return this.require(projectId)
    })
  }

  revoke(projectId: string, revision: number): void {
    const result = this.db
      .prepare(`UPDATE projects SET trustedIdentity = NULL,
      approvalMode = 'always-ask', revision = revision + 1
      WHERE id = ? AND revision = ? AND retiredAt IS NULL AND trustedIdentity IS NOT NULL`)
      .run(projectId, revision)
    if (!result.changes) throw new DesktopError("stale")
  }

  permission(projectId: string, revision: number, mode: ApprovalMode): Project {
    if (!approvalMode.safeParse(mode).success) throw new DesktopError("invalid")
    return transaction(this.db, () => {
      const current = this.require(projectId)
      if (current.revision !== revision) throw new DesktopError("stale")
      if (current.mode === mode) return current
      this.db
        .prepare("UPDATE projects SET approvalMode = ?, revision = revision + 1 WHERE id = ?")
        .run(mode, projectId)
      return { ...current, revision: revision + 1, mode }
    })
  }

  require(projectId: string, workspaceId?: string): Project {
    const row = this.db.prepare(`${active} AND p.id = ?`).get(projectId)
    if (!row) throw new DesktopError("notFound")
    const current = project(row)
    if (!current.trusted || (workspaceId !== undefined && workspaceId !== current.workspaceId)) {
      throw new DesktopError("denied")
    }
    return current
  }
}
