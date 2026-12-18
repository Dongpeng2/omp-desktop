import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { DesktopError } from "../ipc"
import { compareBlocks, restoreBlocks } from "./blocks"
import { captureIndex } from "./git-index"
import type { History } from "./history"
import { safeFile } from "./objects"
import { assertScope, type Context, editorOccupancy, type Write } from "./records"
import type { Comparison, FileRef, IndexRef } from "./types"

export type Plan = {
  history: History
  index: IndexRef
  files: {
    relativePath: string
    parentIdentity: string
    current: FileRef
    bytes: Buffer | null
    comparison: Comparison
    editorBlocked?: true
  }[]
}

function assertIdle(ctx: Context) {
  try {
    assertScope(ctx)
    if (
      ctx.db
        .prepare(`SELECT 1 FROM mutations WHERE (workspaceId=? OR rootIdentity=?)
      AND state NOT IN ('completed','cancelled')`)
        .get(ctx.workspaceId, ctx.root.identity)
    )
      throw new DesktopError("conflict")
  } catch (error) {
    if (error instanceof DesktopError) throw error
    throw new DesktopError("io")
  }
}

export async function plan(ctx: Context, history: History): Promise<Plan> {
  assertIdle(ctx)
  const { root, repository, objects } = ctx
  const index = await captureIndex(root, repository, objects)
  ctx.assertAccess()
  const excluded = new Set<string>()
  for (const ref of [history.indexBefore, history.indexAfter, index]) {
    if (!ref.git) {
      if (index.git) throw new DesktopError("conflict")
      continue
    }
    if (
      !index.git ||
      index.commonIdentity !== ref.commonIdentity ||
      index.adminIdentity !== ref.adminIdentity
    )
      throw new DesktopError("conflict")
    for (const entry of ref.entries)
      if (entry.mode === "160000" || entry.mode === "120000")
        excluded.add(entry.relativePath.toUpperCase())
  }
  const files: Plan["files"] = []
  const paths = new Set<string>()
  for (const { relativePath, parentIdentity, steps, after } of history.files) {
    const path = relativePath.toUpperCase()
    if (paths.has(path)) throw new DesktopError("conflict")
    paths.add(path)
    for (let prefix = path; prefix; prefix = prefix.substring(0, prefix.lastIndexOf("/")))
      if (excluded.has(prefix)) throw new DesktopError("conflict")
    if ((await safeFile(root, relativePath)).parentIdentity !== parentIdentity)
      throw new DesktopError("conflict")
    const current = await objects.capture(root, relativePath)
    ctx.assertAccess()
    // 같은 바이트로 교체된 외부 파일은 줄 비교만으로 구분할 수 없다.
    if (
      after.exists &&
      current.exists &&
      after.sha256 === current.sha256 &&
      !isDeepStrictEqual(after, current)
    )
      throw new DesktopError("conflict")
    const bytes = current.exists ? await objects.get(current.sha256) : null
    ctx.assertAccess()
    files.push({
      relativePath,
      parentIdentity,
      current,
      bytes,
      comparison: compareBlocks(steps, bytes),
    })
  }
  // 뒤 파일을 읽는 사이 앞 파일·부모 또는 인덱스가 바뀐 혼합 기준은 발급하지 않는다.
  for (const { relativePath, parentIdentity, current } of files) {
    if (
      !isDeepStrictEqual(current, await objects.capture(root, relativePath)) ||
      (await safeFile(root, relativePath)).parentIdentity !== parentIdentity
    )
      throw new DesktopError("conflict")
    ctx.assertAccess()
  }
  if (!isDeepStrictEqual(index, await captureIndex(root, repository, objects)))
    throw new DesktopError("conflict")
  assertIdle(ctx)
  const edits = editorOccupancy(ctx.db)
  for (const file of files) {
    if (edits.get({ root: root.identity, path: file.relativePath.toUpperCase() }))
      file.editorBlocked = true
  }
  return { history, index, files }
}

const changeId = z.uuidv4()

export function selectedWrites(
  { history, index, files }: Plan,
  restoreId: string,
  selected: readonly { id: string; relativePath: string; block: string }[],
): Write[] {
  if (
    !selected.length ||
    !changeId.safeParse(restoreId).success ||
    restoreId !== restoreId.toLowerCase() ||
    restoreId === history.sourceId ||
    restoreId === history.checkpointId
  )
    throw new DesktopError("invalid")
  const ids = new Set<string>()
  const byPath = Map.groupBy(selected, ({ id, relativePath }) => {
    if (!changeId.safeParse(id).success || id !== id.toLowerCase() || ids.has(id))
      throw new DesktopError("invalid")
    ids.add(id)
    return relativePath
  })
  const writes: Write[] = []
  for (const [i, file] of files.entries()) {
    const { relativePath, parentIdentity, current, bytes } = file
    const choices = byPath.get(relativePath)
    if (!choices) continue
    if (file.editorBlocked) throw new DesktopError("conflict")
    const source = history.files[i]
    if (source?.relativePath !== relativePath) throw new DesktopError("conflict")
    const blocks = choices.map(({ block }) => block)
    const eligible = new Set<string>()
    if (file.comparison.file) eligible.add("file")
    for (const block of file.comparison.blocks) if (block.eligible) eligible.add(block.id)
    if (!blocks.every((block) => eligible.has(block))) throw new DesktopError("conflict")
    const after = restoreBlocks(source.steps, bytes, blocks)
    if (after === null ? bytes === null : bytes && after.equals(bytes))
      throw new DesktopError("conflict")
    writes.push({
      actor: {
        kind: history.undo ? "restore-undo" : "restore",
        checkpointId: history.checkpointId,
        sourceId: history.sourceId,
        restoreId,
        changeIds: choices.map(({ id }) => id),
      },
      relativePath,
      parentIdentity,
      before: current,
      after,
      index,
    })
  }
  if (writes.length !== byPath.size) throw new DesktopError("invalid")
  return writes
}
