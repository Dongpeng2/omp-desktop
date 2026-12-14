import type { DatabaseSync } from "node:sqlite"
import { transaction } from "../database"
import { DesktopError } from "../ipc"
import { identifier } from "./entry"
import type { Cursor, Measurement } from "./measurement"

const fields = `sourceKey, rowHash, measuredAt, provider, model, api, outcome,
  inputTokens AS input, outputTokens AS output, cacheRead, cacheWrite, cost, currency`
const owner = `FROM sessionIndex i JOIN sessions s ON s.id=i.sessionId
  JOIN workspaces w ON w.id=s.workspaceId AND w.retiredAt IS NULL
  JOIN projects p ON p.id=w.projectId AND p.retiredAt IS NULL
  JOIN workspaces root ON root.projectId=p.id AND root.kind='local' AND root.retiredAt IS NULL
    AND root.rootKey=p.rootKey AND root.displayPath=p.displayPath AND root.identity=p.trustedIdentity
  LEFT JOIN usageCursor c ON c.sessionId=i.sessionId`
const scope = `WHERE i.sessionId=? AND i.deletedAt IS NULL AND i.storeKey<>'' AND i.ompSessionId<>''`

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
}

function timestamp(value: unknown) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 8_640_000_000_000_000
  )
}

const outcomes: Record<Measurement["outcome"], true> = {
  completed: true,
  aborted: true,
  error: true,
  unknown: true,
}
const tokens = ["input", "output", "cacheRead", "cacheWrite"] as const

function validate(row: Record<string, unknown>, hashes: Set<string>): asserts row is Measurement {
  if (
    !digest(row.sourceKey) ||
    !digest(row.rowHash) ||
    !timestamp(row.measuredAt) ||
    identifier(row.provider) !== row.provider ||
    identifier(row.model) !== row.model ||
    identifier(row.api) !== row.api ||
    typeof row.outcome !== "string" ||
    !Object.hasOwn(outcomes, row.outcome) ||
    (row.currency !== null &&
      (typeof row.currency !== "string" || !/^[A-Z]{3}$/.test(row.currency))) ||
    (row.cost !== null &&
      (typeof row.cost !== "number" ||
        !Number.isFinite(row.cost) ||
        row.cost < 0 ||
        row.cost > Number.MAX_SAFE_INTEGER))
  )
    throw new DesktopError("invalid")

  let total = 0
  for (const key of tokens) {
    const value = row[key]
    if (value === null) continue
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw new DesktopError("invalid")
    total += value
  }
  if (!Number.isSafeInteger(total)) throw new DesktopError("invalid")
  if (hashes.has(row.rowHash)) throw new DesktopError("conflict")
  hashes.add(row.rowHash)
}

export class Ledger {
  constructor(private readonly db: DatabaseSync) {}

  cursor(sessionId: string): Cursor | undefined {
    const row = this.db.prepare(`SELECT c.offset, c.hash ${owner} ${scope}`).get(sessionId)
    if (!row) throw new DesktopError("stale")
    if (row.offset === null) return
    if (
      typeof row.offset !== "number" ||
      !Number.isSafeInteger(row.offset) ||
      row.offset < 1 ||
      !digest(row.hash)
    )
      throw new DesktopError("invalid")
    return { offset: row.offset, hash: row.hash }
  }

  commit(
    sessionId: string,
    previous: Cursor | undefined,
    next: Cursor,
    readAt: number,
    rows: readonly Measurement[],
    check: () => void,
  ): void {
    transaction(this.db, () => {
      check()
      if (
        !Number.isSafeInteger(next.offset) ||
        next.offset < 1 ||
        !digest(next.hash) ||
        !timestamp(readAt)
      )
        throw new DesktopError("invalid")
      const current = this.cursor(sessionId)
      if (current?.offset !== previous?.offset || current?.hash !== previous?.hash)
        throw new DesktopError("stale")
      if (
        current &&
        (next.offset < current.offset ||
          (next.offset === current.offset) !== (next.hash === current.hash))
      )
        throw new DesktopError("conflict")

      // 매번 전체 원본을 받아 기존 근거와 대조한 뒤, 새로 확인한 행만 추가한다.
      const pending = new Map<string, Measurement>()
      const hashes = new Set<string>()
      for (const row of rows) {
        validate(row, hashes)
        if (pending.has(row.sourceKey)) throw new DesktopError("conflict")
        pending.set(row.sourceKey, row)
      }
      const saved = this.db
        .prepare(`SELECT ${fields} FROM usage
        WHERE sessionId=? AND rowHash IS NOT NULL`)
        .iterate(sessionId)
      for (const prior of saved) {
        if (!current || typeof prior.sourceKey !== "string") throw new DesktopError("conflict")
        const row = pending.get(prior.sourceKey)
        if (!row) throw new DesktopError("conflict")
        for (const key in prior) {
          if (prior[key] !== row[key as keyof Measurement]) throw new DesktopError("conflict")
        }
        pending.delete(prior.sourceKey)
      }
      if (pending.size) {
        if (current?.offset === next.offset) throw new DesktopError("conflict")
        this.append(sessionId, pending.values())
      }
      const result = this.db
        .prepare(`INSERT INTO usageCursor(sessionId, offset, hash, readAt) VALUES (?, ?, ?, ?)
        ON CONFLICT(sessionId) DO UPDATE SET offset=excluded.offset, hash=excluded.hash, readAt=excluded.readAt
        WHERE excluded.readAt >= usageCursor.readAt`)
        .run(sessionId, next.offset, next.hash, readAt)
      if (!result.changes) throw new DesktopError("stale")
      check()
    })
  }

  private append(sessionId: string, rows: Iterable<Measurement>) {
    const insert = this.db.prepare(`INSERT INTO usage(sessionId, sourceKey, rowHash, measuredAt,
      provider, model, api, outcome, inputTokens, outputTokens, cacheRead, cacheWrite, cost, currency, costReason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    for (const r of rows) {
      const reason = r.cost === null ? "unavailable" : r.currency === null ? "currency" : null
      const result = insert.run(
        sessionId,
        r.sourceKey,
        r.rowHash,
        r.measuredAt,
        r.provider,
        r.model,
        r.api,
        r.outcome,
        r.input,
        r.output,
        r.cacheRead,
        r.cacheWrite,
        r.cost,
        r.currency,
        reason,
      )
      if (!result.changes) throw new DesktopError("conflict")
    }
  }

  entries(sessionId: string): Measurement[] {
    const rows = this.db
      .prepare(`SELECT ${fields} ${owner}
      LEFT JOIN usage u ON u.sessionId=c.sessionId AND u.rowHash IS NOT NULL
      ${scope} ORDER BY u.rowid`)
      .iterate(sessionId)
    const result: Measurement[] = []
    const hashes = new Set<string>()
    for (const row of rows) {
      if (row.sourceKey === null) return result
      validate(row, hashes)
      result.push(row)
    }
    if (!result.length) throw new DesktopError("stale")
    return result
  }
}
