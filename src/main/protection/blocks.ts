import { constants, isUtf8 } from "node:buffer"
import { DesktopError } from "../ipc"
import type { Comparison, VersionStep } from "./types"

type Block = Comparison["blocks"][number]
type Patch = { block: Block; start: number; end: number; bytes: Buffer }

function lines(bytes: Buffer) {
  if (bytes.length > constants.MAX_STRING_LENGTH || !isUtf8(bytes)) return null
  const rows: string[] = []
  const offsets = [0]
  for (let start = 0; start < bytes.length; ) {
    let end = start
    for (;;) {
      const byte = bytes[end]
      if (byte === 10 || byte === 13 || byte === undefined) break
      if ((byte < 32 && byte !== 9) || byte === 127) return null
      end++
    }
    if (bytes[end] === 13) end++
    if (bytes[end] === 10) end++
    rows.push(bytes.toString("utf8", start, end))
    offsets.push(end)
    start = end
  }
  return { bytes, rows, offsets, keys: new Set(rows) }
}

type Text = { bytes: Buffer; rows: string[]; offsets: number[]; keys: Set<string> }

const ambiguous = -2

// When all shared rows of one side fit, the leftmost and rightmost embeddings
// bound every maximal alignment. Never pick one of several possible matches.
function match(source: Text, target: Text) {
  const map = new Int32Array(source.rows.length).fill(-1)
  let j = 0
  for (const [i, row] of source.rows.entries()) {
    if (!target.keys.has(row)) continue
    while (j < target.rows.length && target.rows[j] !== row) j++
    if (j === target.rows.length) return
    map[i] = j++
  }
  j = target.rows.length
  for (let i = map.length - 1; i >= 0; i--) {
    if (map[i] === -1) continue
    do j--
    while (target.rows[j] !== source.rows[i])
    if (map[i] !== j) map[i] = ambiguous
  }
  return map
}

// Moved lines: keep only unique matches no possible pairing crosses.
function uncrossed(a: Text, b: Text) {
  const positions = new Map<string, { first: number; last: number }>()
  for (const [i, row] of b.rows.entries()) {
    const found = positions.get(row)
    if (found) found.last = i
    else positions.set(row, { first: i, last: i })
  }
  const map = new Int32Array(a.rows.length).fill(-1)
  let left = -1
  for (const [i, row] of a.rows.entries()) {
    const pos = positions.get(row)
    if (!pos) continue
    map[i] = pos.first === pos.last && pos.first > left ? pos.first : ambiguous
    left = Math.max(left, pos.last)
  }
  let right = b.rows.length
  for (let i = map.length - 1; i >= 0; i--) {
    const row = a.rows[i]
    const pos = row && positions.get(row)
    if (!pos) continue
    if ((map[i] ?? -1) >= right) map[i] = ambiguous
    right = Math.min(right, pos.first)
  }
  return map
}

function changes(a: Text, b: Text) {
  const forward = match(a, b)
  const matches = forward ?? match(b, a) ?? uncrossed(b, a)
  const map = new Int32Array(a.rows.length).fill(-1)
  const hunks: { from: number; to: number; i: number; j: number; aligned: boolean }[] = []
  let from = 0
  let to = 0
  let aligned = true
  function anchor(i: number, j: number) {
    if (from !== i || to !== j) hunks.push({ from, to, i, j, aligned })
    if (!aligned) map.fill(ambiguous, from, i)
    from = i + 1
    to = j + 1
    aligned = true
  }
  for (const [i, j] of matches.entries()) {
    if (j === ambiguous) aligned = false
    if (j < 0) continue
    if (forward) {
      map[i] = j
      anchor(i, j)
    } else {
      map[j] = i
      anchor(j, i)
    }
  }
  anchor(a.rows.length, b.rows.length)
  return { map, hunks }
}

// A deleted range has no bytes left: its two neighbours must still meet.
function trace(start: number, end: number, map: Int32Array, targetLength: number) {
  if (map[start - 1] === ambiguous || map[end] === ambiguous) return -1
  if (start === end) {
    const left = map[start - 1] ?? -1
    const right = map[end] ?? targetLength
    return (start === 0 || left >= 0) && right === left + 1 ? right : -1
  }
  const first = map[start] ?? -1
  for (let i = start; i < end; i++) {
    if (map[i] !== first + i - start) return -1
  }
  return first
}

function plan(steps: readonly VersionStep[], current: Buffer | null) {
  const blocks: Block[] = []
  let patches: Patch[] = []
  let file = true
  let count = 0
  let binary = false
  function text(bytes: Buffer | null) {
    if (!bytes) return null
    const result = lines(bytes)
    if (!result) binary = true
    return result
  }

  let previous = steps[0] ? steps[0].before : current
  let a = text(previous)
  const originalLength = a?.rows.length ?? -1
  let origins = a ? Int32Array.from(a.rows, (_, i) => i) : undefined
  function advance(next: Buffer | null, step?: VersionStep) {
    if (previous === next || (previous && next && previous.equals(next))) return
    previous = next
    count++
    if (!step?.owned) file = false
    const b = text(next)
    if (!a || !b) {
      for (const { block } of patches) block.eligible = false
      patches = []
      origins = undefined
      a = b
      return
    }

    const { map, hunks } = changes(a, b)
    const length = b.rows.length
    patches = patches.filter((patch) => {
      const start = trace(patch.start, patch.end, map, length)
      const end = start + patch.end - patch.start
      const next = b.rows[end]
      const last = patch.bytes.at(-1)
      const joinsNext = next !== undefined && last !== undefined && last !== 10 && last !== 13
      const joinsCR =
        (last === 13 && next === "\n") ||
        (b.rows[start - 1]?.endsWith("\r") && (patch.block.before || next)?.startsWith("\n"))
      const movesBOM =
        (start === 0) !== (patch.block.beforeLine === 1) &&
        (patch.block.before.startsWith("\uFEFF") || patch.block.after.startsWith("\uFEFF"))
      if (start < 0 || joinsNext || joinsCR || movesBOM) {
        patch.block.eligible = false
        return false
      }
      patch.end = end
      patch.start = start
      return true
    })
    if (step) {
      for (const { from, to, i, j, aligned } of hunks) {
        const bytes = a.bytes.subarray(a.offsets[from], a.offsets[i])
        const block = {
          id: `${step.id}:${from}:${to}`,
          stepId: step.id,
          eligible:
            step.owned && aligned && !!origins && trace(from, i, origins, originalLength) >= 0,
          beforeLine: from + 1,
          afterLine: to + 1,
          before: bytes.toString("utf8"),
          after: b.bytes.toString("utf8", b.offsets[to], b.offsets[j]),
        }
        blocks.push(block)
        if (block.eligible) patches.push({ block, start: to, end: j, bytes })
      }
    }
    if (origins) {
      const result = new Int32Array(length).fill(-1)
      for (const { to, j, aligned } of hunks) {
        if (!aligned) result.fill(ambiguous, to, j)
      }
      for (const [i, j] of map.entries()) {
        if (j >= 0) result[j] = origins[i] ?? -1
      }
      origins = result
    }
    a = b
  }
  const receipts = new Set<string>()
  for (const step of steps) {
    if (!step.id || receipts.has(step.id)) throw new DesktopError("invalid")
    receipts.add(step.id)
    advance(step.before)
    advance(step.after, step)
  }
  advance(current)
  if (a) {
    for (const patch of patches) {
      const start = a.offsets[patch.start]
      const end = a.offsets[patch.end]
      if (start === undefined || end === undefined) throw new DesktopError("conflict")
      patch.start = start
      patch.end = end
    }
  }
  file =
    file &&
    (count === 1 || (count > 1 && blocks.length > 0 && blocks.every((block) => block.eligible)))
  return { comparison: { blocks, file, binary }, patches }
}

export function compareBlocks(steps: readonly VersionStep[], current: Buffer | null): Comparison {
  return plan(steps, current).comparison
}

export function restoreBlocks(
  steps: readonly VersionStep[],
  current: Buffer | null,
  selected: readonly string[],
): Buffer | null {
  const { comparison, patches } = plan(steps, current)
  if (selected.includes("file")) {
    if (selected.length !== 1) throw new DesktopError("invalid")
    if (!comparison.file || !steps[0]) throw new DesktopError("conflict")
    return steps[0].before
  }
  const ids = new Set(selected)
  if (!ids.size || ids.size !== selected.length) throw new DesktopError("invalid")
  if (!current) throw new DesktopError("conflict")
  const parts: Buffer[] = []
  let end = current.length
  // Resolve selected receipts newest first. Disjoint current-byte ranges
  // commute, so assemble the result in one allocation rather than per edit.
  const chosen = patches.reverse().filter((patch) => ids.delete(patch.block.id))
  if (ids.size) throw new DesktopError("conflict")
  for (const patch of chosen.sort((a, b) => b.start - a.start)) {
    if (!patch.block.eligible || patch.end > end) throw new DesktopError("conflict")
    parts.push(current.subarray(patch.end, end), patch.bytes)
    end = patch.start
  }
  parts.push(current.subarray(0, end))
  return Buffer.concat(parts.reverse())
}
