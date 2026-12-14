import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { noticeId as id, noticeRow } from "../../shared/notifications"
import { DesktopError } from "../ipc"

const owner = { sessionId: id, runId: id }
const endedAt = z.int().nonnegative()
const resultAnchor = z
  .strictObject({
    startOffset: z.int().positive(),
    endOffset: z.int().positive(),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine((value) => value.endOffset >= value.startOffset)
export type ResultAnchor = z.infer<typeof resultAnchor>
const event = z.discriminatedUnion("kind", [
  z.strictObject({ ...owner, kind: z.enum(["approval", "question"]), targetKey: id }),
  z.strictObject({
    ...owner,
    kind: z.literal("completed"),
    endedAt,
    anchor: resultAnchor.optional(),
  }),
  z.strictObject({ ...owner, kind: z.literal("error"), endedAt }),
])
const item = noticeRow.extend({ ...owner, projectId: id, workspaceId: id })
const detail = item.extend({ targetKey: id.nullable() })
const fields = `n.id, w.projectId, s.workspaceId, n.sessionId, n.runId, n.kind,
  n.createdAt, n.readAt, p.name AS project,
  CASE WHEN i.deletedAt IS NULL AND p.retiredAt IS NULL AND w.retiredAt IS NULL AND p.trustedIdentity = local.identity THEN i.title END AS title,
  CASE WHEN i.sessionId IS NULL THEN 'missing'
    WHEN i.deletedAt IS NOT NULL THEN 'deleted'
    WHEN i.archivedAt IS NOT NULL THEN 'archived'
    WHEN p.retiredAt IS NOT NULL OR w.retiredAt IS NOT NULL THEN 'retired'
    WHEN local.id IS NULL OR p.trustedIdentity IS NOT local.identity THEN 'untrusted'
    ELSE 'active' END AS availability`
const sources = `FROM notifications n JOIN sessions s ON s.id = n.sessionId
  JOIN workspaces w ON w.id = s.workspaceId JOIN projects p ON p.id = w.projectId
  LEFT JOIN sessionIndex i ON i.sessionId = s.id
  LEFT JOIN workspaces local ON local.projectId = p.id AND local.kind = 'local'
    AND local.retiredAt IS NULL AND local.rootKey = p.rootKey AND local.displayPath = p.displayPath`
const summary = `SELECT ${fields} ${sources}`

export class NotificationStore {
  constructor(private readonly db: DatabaseSync) {}

  insert(input: z.infer<typeof event>) {
    if (!this.db.isTransaction) throw new DesktopError("invalid")
    const data = event.parse(input)
    const { sessionId, runId, kind } = data
    const run = this.db
      .prepare(`SELECT r.state, r.endedAt FROM runs r
      JOIN sessionIndex i ON i.sessionId = r.sessionId
      WHERE r.sessionId = ? AND r.id = ? AND i.archivedAt IS NULL AND i.deletedAt IS NULL`)
      .get(sessionId, runId)
    if ("endedAt" in data) {
      if (run?.state !== kind || run.endedAt !== data.endedAt) throw new DesktopError("stale")
    } else if (run?.state !== "running" || run.endedAt !== null) {
      throw new DesktopError("stale")
    }
    const targetKey = "targetKey" in data ? data.targetKey : null
    const createdAt = "endedAt" in data ? data.endedAt : Date.now()
    const notificationId = randomUUID()
    const saved = this.db
      .prepare(`INSERT INTO notifications(id,sessionId,runId,kind,targetKey,createdAt)
      VALUES (?,?,?,?,?,?) ON CONFLICT(kind,runId,COALESCE(targetKey,'')) DO NOTHING`)
      .run(notificationId, sessionId, runId, kind, targetKey, createdAt)
    const anchor = data.kind === "completed" ? data.anchor : undefined
    if (!saved.changes) {
      if ("endedAt" in data) {
        const previous = this.db
          .prepare(`SELECT n.createdAt, a.startOffset, a.endOffset, a.digest
          FROM notifications n LEFT JOIN notificationResult a ON a.id = n.id
          WHERE n.runId = ? AND n.targetKey IS NULL`)
          .get(runId)
        if (
          previous?.createdAt !== createdAt ||
          previous.startOffset !== (anchor?.startOffset ?? null) ||
          previous.endOffset !== (anchor?.endOffset ?? null) ||
          previous.digest !== (anchor?.digest ?? null)
        )
          throw new DesktopError("conflict")
      }
      return
    }
    if (anchor) {
      this.db
        .prepare("INSERT INTO notificationResult(id,startOffset,endOffset,digest) VALUES (?,?,?,?)")
        .run(notificationId, anchor.startOffset, anchor.endOffset, anchor.digest)
    }
    return item.parse(this.db.prepare(`${summary} WHERE n.id = ?`).get(notificationId))
  }

  detail(notificationId: string) {
    const row = this.db
      .prepare(`SELECT ${fields}, n.targetKey, a.startOffset, a.endOffset, a.digest
      ${sources} LEFT JOIN notificationResult a ON a.id = n.id WHERE n.id = ?`)
      .get(id.parse(notificationId))
    if (!row) throw new DesktopError("notFound")
    const { startOffset, endOffset, digest } = row
    if (startOffset !== null && row.kind !== "completed") throw new DesktopError("invalid")
    const anchor =
      startOffset === null ? null : resultAnchor.parse({ startOffset, endOffset, digest })
    return { ...detail.parse(row), anchor }
  }

  acknowledge(notificationId: string): void {
    const saved = this.db
      .prepare(`UPDATE notifications SET readAt = max(createdAt, ?)
      WHERE id = ? AND readAt IS NULL`)
      .run(Date.now(), id.parse(notificationId))
    if (
      !saved.changes &&
      !this.db.prepare("SELECT 1 FROM notifications WHERE id = ?").get(notificationId)
    ) {
      throw new DesktopError("notFound")
    }
  }

  unread() {
    const row = this.db
      .prepare("SELECT count(*) AS unread FROM notifications WHERE readAt IS NULL")
      .get()
    return z.int().parse(row?.unread)
  }

  inbox(cursor?: string, limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new DesktopError("invalid")
    let boundary: [number, string] | [] = []
    if (cursor !== undefined) {
      const at = this.db
        .prepare("SELECT createdAt FROM notifications WHERE id = ?")
        .get(id.parse(cursor))
      if (typeof at?.createdAt !== "number") throw new DesktopError("notFound")
      boundary = [at.createdAt, cursor]
    }
    const where = boundary.length ? "WHERE (n.createdAt,n.id) < (?,?)" : ""
    const rows = this.db
      .prepare(`${summary} ${where} ORDER BY n.createdAt DESC, n.id DESC LIMIT ?`)
      .all(...boundary, limit + 1)
    const more = rows.length > limit
    if (more) rows.pop()
    const items = rows.map((row) => item.parse(row))
    return {
      items,
      unread: this.unread(),
      nextCursor: more ? items.at(-1)?.id : undefined,
    }
  }
}
