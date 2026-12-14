import { hash } from "node:crypto"
import { expect, test } from "vitest"
import { fileReview, planReview } from "./consent"

const scope = { label: "세션", value: "작업 A" }
const file = { kind: "write" as const, id: crypto.randomUUID(), path: "안내.txt" }

test("R05-AC2 작성할 빈 문서와 없는 문서를 다르게 표시하며 변경 전후 해시를 숨기지 않는다", () => {
  const create = fileReview(true, [scope], { ...file, before: null, after: "" }, false)
  expect(create.action).toBe("파일 만들기")
  expect(create.fields.map((f) => f.value)).toEqual([
    scope.value,
    file.path,
    "파일 없음",
    "빈 파일",
    hash("sha256", ""),
  ])
  const remove = fileReview(true, [scope], { ...file, before: "원본\r\n", after: null }, false)
  expect(remove.destructive).toBe(true)
  expect(remove.fields.map((f) => f.value)).toEqual([
    scope.value,
    file.path,
    "원본\r\n",
    hash("sha256", "원본\r\n"),
    "파일 없음",
  ])
})

test("R05-AC5 따로 검토할 때 교체할 목록과 실제 요청 전문을 구분한다", () => {
  const text = "제목\n\n1. 새 단계"
  const review = planReview(true, [scope], text, [
    { name: "기존", tasks: [{ content: "이전 단계", status: "pending" }] },
  ])
  expect(review.fields.map((f) => f.value)).toEqual([scope.value, "기존\n이전 단계", text])
})
