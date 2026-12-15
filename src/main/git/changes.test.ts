import { expect, test } from "vitest"
import { classify } from "./changes"

const first = { oid: "1".repeat(40), mode: "100644" },
  next = { oid: "2".repeat(40) },
  final = { oid: "3".repeat(40) }
const entry = {
  ...first,
  relativePath: "한글.txt",
  stage: 0,
  skip: false,
  assume: false,
  intent: false,
}

test("R09-AC1 같은 파일의 스테이징과 이후 편집을 합치지 않고 각 기준에서 비교한다", () => {
  expect(classify(first, { ...entry, ...next }, final)).toEqual({
    staged: "modified",
    unstaged: "modified",
  })
  expect(classify(first, { ...entry, ...next }, first)).toEqual({
    staged: "modified",
    unstaged: "modified",
  })
  expect(classify(null, { ...entry, ...next }, null)).toEqual({
    staged: "added",
    unstaged: "deleted",
  })
  expect(classify(first, entry, null)).toEqual({ unstaged: "deleted" })
  expect(classify(first, null, first)).toEqual({ staged: "deleted", untracked: true })
  expect(classify(null, null, first)).toEqual({ untracked: true })
  expect(classify(first, { ...entry, mode: "100755" }, first)).toEqual({ staged: "mode" })
  expect(classify(first, entry, first)).toEqual({})
})

test("R09-AC1 빈 파일·추가 의도·충돌·플래그를 깨끗한 파일이나 삭제로 오인하지 않는다", () => {
  const empty = { oid: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391" }
  expect(classify(null, { ...entry, ...empty }, empty)).toEqual({ staged: "added" })
  expect(classify(null, { ...entry, ...empty, intent: true }, empty)).toEqual({ unstaged: "added" })
  expect(classify(first, { ...entry, stage: 1 }, null)).toEqual({ blocked: "conflict" })
  for (const flags of [{ skip: true }, { assume: true }, { mode: "160000" }, { mode: "120000" }])
    expect(classify(first, { ...entry, ...flags }, null)).toEqual({ blocked: "unsupported" })
  for (const key of [0, 1, 2]) {
    expect(
      classify(
        key === 0 ? undefined : first,
        key === 1 ? undefined : entry,
        key === 2 ? undefined : first,
      ),
    ).toEqual({ blocked: "unsupported" })
  }
})
