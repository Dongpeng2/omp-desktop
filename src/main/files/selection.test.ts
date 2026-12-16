import { expect, test } from "vitest"
import { selectedCode } from "./selection"

const path = "src/배치.ts"
const source = "머리\r\n가𐐀\r나\n끝"
const range = { start: 3, end: 9, expected: "가𐐀\n나\n" }

test("R08-AC2 대조한 선택만 원래 개행과 UTF-16 행·열로 돌리고 같은 위치의 다른 글은 거부한다", () => {
  expect(selectedCode(path, source, range)).toEqual({
    path,
    text: "가𐐀\r나\n",
    startLine: 2,
    startColumn: 1,
    endLine: 4,
    endColumn: 1,
  })
  expect(() => selectedCode(path, source.replace("가", "다"), range)).toThrow("stale")
  expect(() => selectedCode(path, source, { ...range, end: 5 })).toThrow("invalid")
})

test("R08-AC2 선택 밖에 보호할 값이 있거나 경로 자체가 비공개이면 짧은 인용도 거부한다", () => {
  const slice = { start: 0, end: 2, expected: "선택" }
  expect(() => selectedCode(".env.local", "선택", slice)).toThrow("denied")
  expect(() => selectedCode(path, "선택\n다른 줄\u202e", slice)).toThrow("denied")
  expect(() => selectedCode(path, "선택\nsecret = 'not-a-real-value'", slice)).toThrow("denied")
})
