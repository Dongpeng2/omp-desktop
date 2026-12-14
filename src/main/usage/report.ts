import type { DatabaseSync } from "node:sqlite"
import type { Session } from "../../shared/session"
import { DesktopError } from "../ipc"
import { RpcError } from "../omp/rpc"
import { Projects } from "../projects"
import { SessionIndex } from "../session-index"
import { Worktrees } from "../worktrees"
import { attributable } from "./attribution"
import { Ledger } from "./ledger"
import { scan } from "./scan"
import { totals } from "./totals"

type Source = {
  projectId: string
  sessionId: string
  title: string
  readAt: number | null
  stale: boolean
}

export async function report(
  db: DatabaseSync,
  agent: string,
  providers: ReadonlySet<string>,
  current: () => void,
) {
  current()
  const projects = new Projects(db),
    index = new SessionIndex(db),
    trees = new Worktrees(db, projects),
    ledger = new Ledger(db)
  const allowed = new Set(
    projects
      .list()
      .filter((p) => p.trusted)
      .map((p) => p.projectId),
  )
  const sessions = index.list(undefined, "active", "").concat(index.list(undefined, "archived", ""))
  const loaded = db.prepare("SELECT readAt FROM usageCursor WHERE sessionId=?")
  const parent =
    db.prepare(`SELECT i.sessionId FROM sessionIndex i JOIN sessions s ON s.id=i.sessionId
    WHERE s.workspaceId=? AND i.ompSessionId=? AND i.deletedAt IS NULL LIMIT 2`)
  const sources: Source[] = []
  const expires = performance.now() + 8000
  function check() {
    current()
    if (performance.now() > expires) throw new DesktopError("timeout")
  }
  async function refresh(session: Session) {
    const { projectId, workspaceId, sessionId, title } = session
    const workspace = trees.require(projectId, workspaceId)
    const stored = index.require(session)
    const saved = { storeKey: stored.storeKey, ompSessionId: stored.ompSessionId, title }
    const previous = ledger.cursor(sessionId)
    const source = await scan(saved, workspace.displayPath, agent, previous, check)
    let inherited: { ompSessionId: string; source: typeof source } | undefined
    if (source.parentSession) {
      const candidates = parent.all(workspaceId, source.parentSession)
      const id = candidates[0]?.sessionId
      if (candidates.length !== 1 || typeof id !== "string") throw new DesktopError("conflict")
      const prior = index.require({ projectId, workspaceId, sessionId: id })
      const original = {
        storeKey: prior.storeKey,
        ompSessionId: prior.ompSessionId,
        title: prior.session.title,
      }
      inherited = {
        ompSessionId: original.ompSessionId,
        source: await scan(original, workspace.displayPath, agent, ledger.cursor(id), check),
      }
    }
    const entries = attributable(source, inherited)
    check()
    trees.require(projectId, workspaceId)
    const now = index.require(session)
    if (
      now.ompSessionId !== stored.ompSessionId ||
      now.storeKey !== stored.storeKey ||
      now.session.revision !== session.revision
    )
      throw new DesktopError("stale")
    ledger.commit(sessionId, previous, source.cursor, Date.now(), entries, check)
  }
  for (const session of sessions) {
    const { sessionId, projectId, title } = session
    if (!allowed.has(projectId)) continue
    let stale = true
    try {
      check()
      await refresh(session)
      stale = false
    } catch (error) {
      // A failed source may retain its last evidence. A retired connection may not return any.
      current()
      if (!(error instanceof DesktopError || error instanceof RpcError)) throw error
    }
    const readAt = loaded.get(sessionId)?.readAt ?? null
    if (
      readAt !== null &&
      (!Number.isSafeInteger(readAt) || typeof readAt !== "number" || readAt < 0)
    )
      throw new DesktopError("invalid")
    sources.push({ projectId, sessionId, title, readAt, stale })
  }
  current()
  for (const id of allowed) projects.require(id)
  function* rows() {
    for (const { sessionId, projectId, readAt } of sources) {
      if (readAt === null) continue
      for (const row of ledger.entries(sessionId)) {
        if (row.provider !== null && !providers.has(row.provider)) row.provider = null
        yield { ...row, sessionId, projectId }
      }
    }
  }
  return { sources, totals: totals(rows()) }
}
