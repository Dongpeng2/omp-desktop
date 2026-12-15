import { expect, test } from "vitest"
import { decodeFile, encodeFile, excerpt } from "./codec"

test("R08-AC1 UTF-8 BOM은 하나만 분리하고 바이너리와 손상된 인코딩은 열지 않는다", () => {
  expect(decodeFile(Buffer.from("\uFEFF\uFEFF글\r\n"))).toEqual({ text: "\uFEFF글\r\n", bom: true })
  expect(decodeFile(Buffer.from("\uFFFD"))).toEqual({ text: "\uFFFD", bom: false })
  for (const bytes of [
    Buffer.from([0xff, 0xfe, 0x61, 0]),
    Buffer.from([0xef, 0xbb, 0xbf, 0xe1, 0x80]),
    Buffer.from("text\0data"),
    Buffer.from("data\x01"),
  ]) {
    expect(() => decodeFile(bytes)).toThrow("unsupported")
  }
})

test("R08-AC1 원본과 같은 편집본은 BOM·한글 조합·혼합 개행까지 같은 바이트로 저장한다", () => {
  const original = Buffer.from("\uFEFF\uFEFF글\r\n글\r마지막\n")
  expect(encodeFile(decodeFile(original), "\uFEFF글\n글\n마지막\n")).toEqual(original)
  expect(encodeFile(decodeFile(Buffer.alloc(0)), "")).toEqual(Buffer.alloc(0))
})

test("R08-AC1 줄을 삽입·교체·삭제해도 나머지 줄과 교체한 줄의 개행은 밀리지 않는다", () => {
  const original = decodeFile(Buffer.from("\uFEFF머리\r\n수정\n유지\r삭제\r\n뒤\n끝"))
  expect(encodeFile(original, "추가\n머리\n교체\n유지\n뒤\n끝")).toEqual(
    Buffer.from("\uFEFF추가\r\n머리\r\n교체\n유지\r뒤\n끝"),
  )
  expect(encodeFile(original, "머리\n수정\n유지\n삭제\n뒤")).toEqual(
    Buffer.from("\uFEFF머리\r\n수정\n유지\r삭제\r\n뒤"),
  )
  expect(encodeFile(decodeFile(Buffer.from("한\r\n글")), "한\n글\n")).toEqual(
    Buffer.from("한\r\n글\r\n"),
  )
})

test("R08-AC1 반복되는 줄도 편집한 구간 바깥의 원래 개행을 유지한다", () => {
  const original = decodeFile(Buffer.from("반복\r\n중간\n반복\r끝"))
  expect(encodeFile(original, "중간\n반복\n끝")).toEqual(Buffer.from("중간\n반복\r끝"))
  expect(encodeFile(original, "변경\n중간\n반복\n수정")).toEqual(
    Buffer.from("변경\r\n중간\n반복\r수정"),
  )
})

test("R08-AC1 뒷줄을 맨 앞에 붙여 넣더라도 사이에 있는 원문 개행은 바꾸지 않는다", () => {
  const original = decodeFile(Buffer.from("하나\r\n둘\n셋\r넷\n끝"))
  expect(encodeFile(original, "넷\n하나\n둘\n셋\n넷\n추가\n끝").toString()).toContain(
    "하나\r\n둘\n셋\r넷\n",
  )
})

test("R08-AC1 삭제로 CR과 빈 줄의 LF가 이웃해도 줄이 하나 더 사라지지 않는다", () => {
  const original = decodeFile(Buffer.from("앞\r삭제\r\n\n끝"))
  expect(encodeFile(original, "앞\n\n끝")).toEqual(Buffer.from("앞\r\r\n끝"))
})

test("R08-AC1 다시 열 때 내용이나 BOM 여부가 바뀌는 편집본은 저장하지 않는다", () => {
  const original = decodeFile(Buffer.from("문서"))
  for (const edit of ["앞\uD800", "\uDC00뒤", "\uFEFF문서", "문\0서", "\x01"]) {
    expect(() => encodeFile(original, edit)).toThrow("invalid")
  }
})

test("R08-AC2 편집기의 UTF-16 선택을 원래 개행과 1부터 시작하는 줄·열로 돌린다", () => {
  const text = "머리\r\nx𐐀한\r다\n끝"
  expect(excerpt(text, 1, 6)).toEqual({
    text: "리\r\nx𐐀",
    startLine: 1,
    startColumn: 2,
    endLine: 2,
    endColumn: 4,
  })
  expect(excerpt(text, 4, 10)).toEqual({
    text: "𐐀한\r다\n",
    startLine: 2,
    startColumn: 2,
    endLine: 4,
    endColumn: 1,
  })
  expect(excerpt(text, 10, 11).text).toBe("끝")
})

test("R08-AC2 정규화한 범위를 벗어나거나 빈 선택·서로게이트 분리를 거절한다", () => {
  for (const [start, end] of [
    [-1, 1],
    [0, 5],
    [1, 1],
    [4, 2],
    [0.5, 2],
    [0, Number.NaN],
    [3, 4],
    [0, 3],
  ] as const) {
    expect(() => excerpt("앞\r\n𐐀", start, end)).toThrow("invalid")
  }
})
