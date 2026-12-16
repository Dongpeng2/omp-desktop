import type { CodeSelection } from "../shared/files"

// 입력과 비교 화면은 LF 기준이다. 실제 원문과 행·열은 main에서 다시 대조한다.
export function codeRange(text: string, start: number, end: number): CodeSelection["range"] {
  let line = 1
  let offset = 0
  function advance(to: number) {
    while (offset < to) {
      const next = text.indexOf("\n", offset)
      if (next < 0 || next >= to) break
      line++
      offset = next + 1
    }
    return to - offset + 1
  }
  const startColumn = advance(start)
  const startLine = line
  const endColumn = advance(end)
  return {
    start,
    end,
    expected: text.slice(start, end),
    startLine,
    startColumn,
    endLine: line,
    endColumn,
  }
}
