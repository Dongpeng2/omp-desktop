import { expect, test } from "vitest"
import { appendComment, commentMatches } from "./code-comment"
import type { CodeFeedback } from "./files"

const feedback: CodeFeedback = {
  source: { kind: "editor", path: "src/제목.md", handle: crypto.randomUUID(), revision: 3 },
  range: {
    start: 3,
    end: 8,
    expected: "가\n```",
    startLine: 2,
    startColumn: 1,
    endLine: 3,
    endColumn: 4,
  },
  comment: "줄 간격을 확인하세요.\n제목은 그대로 두세요.",
}

test("R08-AC2 원래 초안과 의견을 그대로 구별하고 선택문 안의 코드 울타리는 중간에 닫지 않는다", () => {
  const original = "기존 본문\r\n다음 줄"
  const quote = "가\r\n```"
  const actual = appendComment(original, feedback, quote)
  expect(actual).toBe(
    `${original}\n\nsrc/제목.md:2:1–3:4\n\`\`\`\`\n가\r\n\`\`\`\n\`\`\`\`\n${feedback.comment}`,
  )
  expect(commentMatches(original, feedback, actual)).toBe(true)
  expect(commentMatches(original, feedback, actual.replace("가", "나"))).toBe(false)
  expect(commentMatches(original, feedback, actual.replace("\r\n", "\n"))).toBe(false)
  expect(commentMatches(original, feedback, actual.replace(".\n제목", ".\r\n제목"))).toBe(false)
})
