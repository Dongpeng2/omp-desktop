import { isUtf8 } from "node:buffer"
import { hash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { Changes } from "../../shared/recovery"
import { DesktopError } from "../ipc"
import type { Plan } from "./plan"
import type { FileRef } from "./types"

type Choice = { id: string; relativePath: string; block: string }

function revision(ref: FileRef) {
  return ref.exists ? { size: ref.size, sha256: ref.sha256 } : null
}

export function project({ history, files, index }: Plan, previewId: string) {
  const choices = new Map<string, Choice>()
  let remaining = 1024 * 1024
  const view: Changes = {
    previewId,
    undo: history.undo,
    indexChanged:
      !isDeepStrictEqual(history.indexBefore, history.indexAfter) ||
      !isDeepStrictEqual(history.indexAfter, index),
    excluded: history.excluded.map(({ relativePath, reason }) => ({ path: relativePath, reason })),
    changes: [],
    conflicts: [],
  }
  for (const [i, { relativePath, current, bytes, comparison, editorBlocked }] of files.entries()) {
    const source = history.files[i]
    if (source?.relativePath !== relativePath) throw new DesktopError("conflict")
    function choice(block: string) {
      if (editorBlocked) return
      const id = randomUUID()
      choices.set(id, { id, relativePath, block })
      return { id }
    }
    if (editorBlocked || !comparison.file || comparison.blocks.some((block) => !block.eligible))
      view.conflicts.push(relativePath)
    const change: Changes["changes"][number] = {
      path: relativePath,
      ...(editorBlocked && { editorBlocked }),
      ...(comparison.file && choice("file")),
      before: revision(source.before),
      after: revision(source.after),
      current: revision(current),
      binary: comparison.binary,
      blocks: comparison.blocks.map(({ id, eligible, beforeLine, afterLine, before, after }) => ({
        ...(eligible && choice(id)),
        beforeLine,
        afterLine,
        before,
        after,
      })),
    }
    function text(key: "before" | "after" | "current", data: Buffer | null | undefined) {
      const ref = change[key]
      if (!ref || !data || data.length > remaining || data.length > 64 * 1024) return
      // 작업 뒤 다른 세션의 영수증이 붙으면 마지막 단계가 작업 사후본이 아닐 수 있다.
      if (data.length !== ref.size || hash("sha256", data) !== ref.sha256) return
      if (data.includes(0) || !isUtf8(data)) return
      change[`${key}Text`] = data.toString("utf8")
      remaining -= data.length
    }
    if (!comparison.binary) {
      text("before", source.steps[0]?.before)
      text("after", source.steps.at(-1)?.after)
      text("current", bytes)
    }
    view.changes.push(change)
  }
  return { view, choices }
}

export function selection(choices: ReadonlyMap<string, Choice>, ids: readonly string[]): Choice[] {
  if (!ids.length || ids.length > choices.size) throw new DesktopError("invalid")
  const requested = new Set(ids)
  const selected: Choice[] = []
  // project가 경로별로 파일과 자식 블록을 연속 발급한다. 요청 순서로는 처리하지 않는다.
  for (const choice of choices.values()) {
    if (!requested.has(choice.id)) continue
    const previous = selected.at(-1)
    if (
      previous?.relativePath === choice.relativePath &&
      (previous.block === "file" || choice.block === "file")
    )
      throw new DesktopError("invalid")
    selected.push(choice)
  }
  if (selected.length !== ids.length) throw new DesktopError("invalid")
  return selected
}
