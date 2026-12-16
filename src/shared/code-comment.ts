import type { CodeFeedback, CodeSelection } from "./files"

export function codeLocation({ source, range }: CodeSelection) {
  const span = `${range.startLine}:${range.startColumn}–${range.endLine}:${range.endColumn}`
  const path = `${source.path}:${span}`
  if (source.kind === "editor") return path
  const origin =
    source.side === "staged"
      ? "HEAD → Index"
      : source.side === "unstaged"
        ? "Index → Worktree"
        : "Worktree"
  return `${path} (${origin}, ${source.version === "before" ? "−" : "+"})`
}

function delimiters(feedback: CodeFeedback) {
  let width = 3
  for (const [run] of feedback.range.expected.matchAll(/`+/g))
    width = Math.max(width, run.length + 1)
  const fence = "`".repeat(width)
  return {
    open: `${codeLocation(feedback)}\n${fence}\n`,
    close: `\n${fence}\n${feedback.comment}`,
  }
}

export function appendComment(
  body: string,
  feedback: CodeFeedback,
  text = feedback.range.expected,
) {
  const { open, close } = delimiters(feedback)
  return (body ? body + "\n\n" : "") + open + text + close
}

// LF로 표시한 선택 안에서만 원문 개행이 다를 수 있다. 기존 입력과 의견은 그대로여야 한다.
export function commentMatches(body: string, feedback: CodeFeedback, actual: string) {
  const { open, close } = delimiters(feedback)
  const offset = body.length + (body ? 2 : 0)
  if (
    !actual.startsWith(body) ||
    (body && !actual.startsWith("\n\n", body.length)) ||
    !actual.startsWith(open, offset) ||
    !actual.endsWith(close)
  )
    return false
  return (
    actual.slice(offset + open.length, -close.length).replace(/\r\n?/g, "\n") ===
    feedback.range.expected
  )
}
