import { isUtf8 } from "node:buffer"
import { DesktopError } from "../ipc"

const binary = /(?![\t\n\f\r])\p{Cc}/u

export function decodeFile(bytes: Buffer) {
  if (!isUtf8(bytes)) throw new DesktopError("unsupported")
  const text = bytes.toString("utf8")
  if (binary.test(text)) throw new DesktopError("unsupported")
  const bom = text.startsWith("\uFEFF")
  return { text: bom ? text.slice(1) : text, bom }
}

function restoreEndings(original: string, edited: string) {
  if (!original.includes("\r") || !edited.includes("\n")) return edited
  const before = original.replace(/\r\n?/g, "\n")
  if (before === edited) return original

  const endings = original.match(/\r\n?|\n/g) ?? []
  const first = endings[0] ?? "\n"
  if (endings.every((ending) => ending === first)) return edited.replaceAll("\n", first)

  // Match whole lines, not newline ordinals: inserting a line must not shift later endings.
  const lines = before.split("\n")
  const result = edited.split("\n")
  let start = 0
  let end = result.length - 1
  let oldEnd = endings.length
  while (start < end && start < oldEnd && lines[start] === result[start]) {
    result[start] = `${result[start]}${endings[start]}`
    start++
  }
  while (start < end && start < oldEnd && lines[oldEnd - 1] === result[end - 1]) {
    end--
    oldEnd--
    result[end] = `${result[end]}${endings[oldEnd]}`
  }

  const positions = new Map<string, number[]>()
  for (let i = oldEnd - 1; i >= start; i--) {
    const line = lines[i] as string
    const indices = positions.get(line)
    if (indices) indices.push(i)
    else positions.set(line, [i])
  }

  let next = start
  let lastMatch = start - 1
  for (let i = start; i < end; i++) {
    const line = result[i] as string
    const indices = positions.get(line)
    let match = indices?.pop()
    // Prefer the next occurrence, but a pasted or moved line can restart an earlier run.
    while (indices?.length && match !== undefined && match <= lastMatch) match = indices.pop()
    if (match !== undefined) {
      lastMatch = match
      next = match
    }
    result[i] = line + (next < oldEnd ? endings[next] : first)
    next++
  }
  // Adjacent CR and LF from separate lines must not collapse into one CRLF.
  for (let i = Math.max(start, 1); i <= end; i++) {
    if (result[i] === "\n" && result[i - 1]?.endsWith("\r")) result[i] = "\r\n"
  }
  return result.join("")
}

export function encodeFile(original: { text: string; bom: boolean }, edited: string) {
  if (
    !edited.isWellFormed() ||
    binary.test(edited) ||
    (!original.bom && edited.startsWith("\uFEFF"))
  ) {
    throw new DesktopError("invalid")
  }
  const text = restoreEndings(original.text, edited.replace(/\r\n?/g, "\n"))
  return Buffer.from(original.bom ? `\uFEFF${text}` : text)
}

export function excerpt(text: string, start: number, end: number) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    throw new DesktopError("invalid")
  }
  let index = 0
  let offset = 0
  let line = 1
  let column = 1
  function advance(to: number) {
    while (offset < to && index < text.length) {
      const char = text[index++]
      if (char === "\r" || char === "\n") {
        if (char === "\r" && text[index] === "\n") index++
        line++
        column = 1
      } else {
        column++
      }
      offset++
    }
    return { index, line, column }
  }

  const from = advance(start)
  const to = advance(end)
  const selection = text.slice(from.index, to.index)
  if (offset !== end || !selection.isWellFormed()) throw new DesktopError("invalid")
  return {
    text: selection,
    startLine: from.line,
    startColumn: from.column,
    endLine: to.line,
    endColumn: to.column,
  }
}
