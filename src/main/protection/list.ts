import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import type { RecoveryList } from "../../shared/recovery"
import { DesktopError } from "../ipc"
import { inspectInterruption, type Observation, recordedPath } from "./interrupted"
import { separate } from "./objects"
import { assertOwner, type Expected, manifest, type OwnerContext, readRef } from "./records"

const id = z.uuid().lowercase()
const source = z.object({
  id,
  kind: z.enum(["checkpoint", "undo"]),
  createdAt: z.int().nonnegative(),
  files: z.int().nonnegative(),
  interrupted: z.union([z.literal(0), z.literal(1)]).transform(Boolean),
})

function revision(ref: Expected) {
  return ref.exists ? { size: ref.size, sha256: ref.sha256 } : null
}

export async function recoveryList(ctx: OwnerContext): Promise<{
  view: RecoveryList
  pending: Map<string, Observation>
}> {
  try {
    const { sessionId, workspaceId, generation } = ctx
    const scope = { $session: sessionId, $workspace: workspaceId, $root: ctx.root.identity }
    const active = ctx.db.prepare(`SELECT 1 FROM sessionIndex
      WHERE sessionId=? AND deletedAt IS NULL AND archivedAt IS NULL`)
    function checkAccess() {
      assertOwner(ctx)
      if (
        ctx.sessionId !== sessionId ||
        ctx.workspaceId !== workspaceId ||
        ctx.generation !== generation ||
        ctx.root.identity !== scope.$root
      )
        throw new DesktopError("stale")
      if (sessionId !== null && !active.get(sessionId)) throw new DesktopError("denied")
    }
    checkAccess()
    separate(ctx.root, ctx.objects.directory)
    if (ctx.repository) separate(ctx.repository, ctx.objects.directory)
    const pending = new Map<string, Observation>()
    const interruptions: RecoveryList["interruptions"] = []
    const unresolved = ctx.db.prepare(`SELECT id,state,createdAt,rootIdentity=$root AND
      ($session IS NULL OR (sessionId=$session AND workspaceId=$workspace)) AS visible FROM mutations
      WHERE (rootIdentity=$root OR ($session IS NOT NULL AND workspaceId=$workspace))
        AND state NOT IN ('completed','cancelled')
      ORDER BY createdAt DESC,id`)
    const open = unresolved.all(scope)
    let workspaceBlocked = false
    for (const row of open) {
      if (!row.visible) {
        workspaceBlocked = true
        continue
      }
      const key = id.parse(row.id)
      let seen: Observation
      try {
        seen = await inspectInterruption(ctx, key)
      } catch (error) {
        if (!(error instanceof DesktopError)) throw error
        checkAccess()
        interruptions.push({ id: key, path: recordedPath(ctx, key), state: "unavailable" })
        continue
      }
      checkAccess()
      pending.set(seen.id, seen)
      interruptions.push({
        id: seen.id,
        path: seen.relativePath,
        state: seen.state,
        before: revision(seen.before),
        expected: revision(seen.expected),
        current: revision(seen.current),
        unknownResidue: seen.stage === "unknown" || seen.held === "unknown",
      })
    }
    if (sessionId === null) {
      if (open.length && !isDeepStrictEqual(open, unresolved.all(scope)))
        throw new DesktopError("stale")
      return { view: { items: [], interruptions }, pending }
    }
    const sources = ctx.db.prepare(`WITH points AS (
      SELECT c.* FROM checkpoints c JOIN runs r ON r.id=c.runId
      WHERE r.sessionId=$session
      GROUP BY c.runId HAVING count(*)=1 AND c.state IN ('completed','interrupted')
        AND c.sourceRef IS NOT NULL AND NOT EXISTS (SELECT 1 FROM restores WHERE id=c.id)
    )
    SELECT c.id AS id,'checkpoint' AS kind,c.createdAt AS createdAt,c.state='interrupted' AS interrupted,
      (SELECT count(*) FROM changes WHERE checkpointId=c.id) AS files,c.runId,c.sourceRef
    FROM points c
    UNION ALL
    SELECT r.id,'undo',min(m.createdAt),max(i.state='cancelled'),sum(i.state='applied'),c.runId,c.sourceRef
    FROM points c JOIN restores r ON r.checkpointId=c.id
    JOIN mutations m ON m.restoreId=r.id
    JOIN restoreItems i ON i.restoreId=r.id AND i.relativePath=m.relativePath AND i.preRef=m.preRef
    WHERE r.state='completed' AND m.kind='restore' AND m.sourceId=c.id AND m.checkpointId=c.id
      AND m.sessionId=$session AND m.workspaceId=$workspace AND m.rootIdentity=$root
      AND m.observedRef IS NOT NULL AND ((i.state='applied' AND m.state='completed')
        OR (i.state='cancelled' AND m.state='cancelled'))
      AND NOT EXISTS (SELECT 1 FROM checkpoints WHERE id=r.id)
      AND NOT EXISTS (SELECT 1 FROM mutations WHERE sourceId=r.id AND state!='cancelled')
    GROUP BY r.id
    HAVING sum(i.state='applied')>0 AND max(m.ordinal)=count(*)-1
      AND count(*)=count(DISTINCT i.relativePath)
      AND count(*)=(SELECT count(*) FROM mutations WHERE restoreId=r.id)
      AND count(*)=(SELECT count(*) FROM restoreItems WHERE restoreId=r.id)
    ORDER BY createdAt DESC,id`)
    const rows = sources.all(scope)
    const items: RecoveryList["items"] = []
    for (const row of rows) {
      const item = source.parse(row)
      if (item.kind === "checkpoint") {
        if (typeof row.sourceRef !== "string") throw new DesktopError("invalid")
        // 목록에서는 명세 소유권만 대조한다. 전체 파일과 인덱스 원본은 미리보기에서 검증한다.
        const point: z.infer<typeof manifest> = await readRef(ctx, row.sourceRef, manifest)
        checkAccess()
        if (
          point.id !== item.id ||
          point.runId !== row.runId ||
          point.sessionId !== ctx.sessionId ||
          point.projectId !== ctx.projectId ||
          point.workspaceId !== ctx.workspaceId ||
          point.rootIdentity !== ctx.root.identity ||
          point.index.git !== !!ctx.repository
        )
          throw new DesktopError("conflict")
      }
      items.push(item)
    }
    if (
      (rows.length && !isDeepStrictEqual(rows, sources.all(scope))) ||
      ((open.length || rows.length) && !isDeepStrictEqual(open, unresolved.all(scope)))
    )
      throw new DesktopError("stale")
    return {
      view: { items, interruptions, ...(workspaceBlocked && { workspaceBlocked: true as const }) },
      pending,
    }
  } catch (error) {
    if (error instanceof DesktopError) throw error
    if (error instanceof z.ZodError) throw new DesktopError("invalid")
    throw new DesktopError("io")
  }
}
