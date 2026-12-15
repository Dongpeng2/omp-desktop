import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { DesktopError } from "../ipc"

export type Span = { at: number; count: number }
export type Change = { before: Span; after: Span }

function check(ok: unknown): asserts ok {
  if (!ok) throw new DesktopError("unsupported")
}

const maxBytes = 1024 * 1024
const maxLines = 50_000

export class SelectionLimit extends DesktopError {
  constructor(readonly limit: "size" | "lines") {
    super("unsupported")
  }
}

type Lines = { size: number; slice(start: number, end: number): Buffer }

function lines(bytes: Buffer): Lines {
  check(bytes.length <= maxBytes && isUtf8(bytes))
  check(!/(?![\t\n]|\r\n)[\p{Cc}\p{Bidi_Control}]/u.test(bytes.toString()))
  const offsets = [0]
  let pos = 0
  while (pos < bytes.length) {
    check(offsets.length <= maxLines)
    const lf = bytes.indexOf(10, pos)
    pos = lf < 0 ? bytes.length : lf + 1
    offsets.push(pos)
  }
  return {
    size: offsets.length - 1,
    slice(start: number, end: number) {
      const from = offsets[start]
      const to = offsets[end]
      check(from !== undefined && to !== undefined && from <= to)
      return bytes.subarray(from, to)
    },
  }
}

export function chosen(
  before: Buffer,
  after: Buffer,
  changes: readonly Change[],
  selected: ReadonlySet<number>,
): Buffer {
  if (!selected.size) return before
  for (const index of selected)
    check(Number.isInteger(index) && index >= 0 && index < changes.length)
  return rebuild(lines(before), lines(after), changes, selected)
}

function rebuild(a: Lines, b: Lines, changes: readonly Change[], selected?: ReadonlySet<number>) {
  const parts: Buffer[] = []
  let oldEnd = 0
  let newEnd = 0
  let copyFrom = 0
  let lineCount = a.size
  for (const [index, { before: left, after: right }] of changes.entries()) {
    check(!index || left.at > oldEnd)
    check(a.slice(oldEnd, left.at).equals(b.slice(newEnd, right.at)))
    oldEnd = left.at + left.count
    newEnd = right.at + right.count
    const replacement = b.slice(right.at, newEnd)
    check(!a.slice(left.at, oldEnd).equals(replacement))
    if (selected && !selected.has(index)) continue
    lineCount += right.count - left.count
    parts.push(a.slice(copyFrom, left.at), replacement)
    copyFrom = oldEnd
  }
  check(a.slice(oldEnd, a.size).equals(b.slice(newEnd, b.size)))
  parts.push(a.slice(copyFrom, a.size))
  if (lineCount > maxLines) throw new SelectionLimit("lines")
  const size = parts.reduce((total, part) => total + part.length, 0)
  if (size > maxBytes) throw new SelectionLimit("size")
  return Buffer.concat(parts, size)
}

function blob(bytes: Buffer) {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
}

function span(start: string, length = "1"): Span {
  const count = Number(length)
  return { at: Number(start) - (count ? 1 : 0), count }
}

const diffHeader = Buffer.from("diff --git a/a b/b\n")
const paths = Buffer.from("--- a/a\n+++ b/b\n")
const missingLF = Buffer.from("\n\\ No newline at end of file\n")

export function parseChanges(before: Buffer, after: Buffer, stdout: Buffer): Change[] {
  const source = lines(before)
  check(before.equals(after) === !stdout.length)
  if (!stdout.length) return []
  const target = lines(after)
  let offset = 0
  function line() {
    const start = offset
    offset = stdout.indexOf(10, start) + 1
    check(offset)
    return stdout.subarray(start, offset)
  }
  function consume(bytes: Buffer) {
    check(stdout.subarray(offset, offset + bytes.length).equals(bytes))
    offset += bytes.length
  }
  consume(diffHeader)
  const digest = line()
  check(digest.length <= 96)
  const index = /^index ([a-f0-9]{7,40})\.\.([a-f0-9]{7,40}) 100644\n$/.exec(
    digest.toString("latin1"),
  )
  check(
    index?.[1] && index[2] && blob(before).startsWith(index[1]) && blob(after).startsWith(index[2]),
  )
  consume(paths)
  const changes: Change[] = []
  let a = 0
  let b = 0
  while (offset < stdout.length) {
    const header = line()
    // Git can truncate the function label in the middle of a UTF-8 sequence.
    const end = header.indexOf(" @@")
    check(end >= 0 && end <= 32)
    const match = /^@@ -(\d{1,6})(?:,(\d{1,6}))? \+(\d{1,6})(?:,(\d{1,6}))?$/.exec(
      header.toString("latin1", 0, end),
    )
    check(match?.[1] && match[3])
    const left = span(match[1], match[2])
    const right = span(match[3], match[4])
    check(a <= left.at && b <= right.at)
    a = left.at
    b = right.at
    const first = changes.length
    let block: Change | undefined
    while (a < left.at + left.count || b < right.at + right.count) {
      const prefix = stdout.toString("latin1", offset, offset + 1)
      offset++
      let content: Buffer
      if (prefix === " ") {
        block = undefined
        content = source.slice(a, a + 1)
        check(content.equals(target.slice(b, b + 1)))
        a++
        b++
      } else {
        if (!block) {
          block = { before: { at: a, count: 0 }, after: { at: b, count: 0 } }
          changes.push(block)
        }
        if (prefix === "-") {
          check(!block.after.count)
          content = source.slice(a, a + 1)
          block.before.count++
          a++
        } else {
          check(prefix === "+")
          content = target.slice(b, b + 1)
          block.after.count++
          b++
        }
      }
      consume(content)
      if (content.at(-1) !== 10) consume(missingLF)
    }
    check(changes.length > first && a === left.at + left.count && b === right.at + right.count)
  }
  check(changes.length && rebuild(source, target, changes).equals(after))
  return changes
}
