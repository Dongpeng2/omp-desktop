import { randomUUID } from "node:crypto"
import { expect, test } from "vitest"
import { changesApi } from "../../shared/changes"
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

test("R09-AC1 미리보기는 비교와 선택만 받고 인덱스 결과 이외의 내부 자료를 거부한다", () => {
  const requestId = randomUUID()
  const input = {
    link: { projectId: randomUUID(), workspaceId: randomUUID() },
    revision: randomUUID(),
    id: randomUUID(),
    side: "staged",
    comparisonId: randomUUID(),
    action: "unstage",
    selection: [randomUUID()],
  }
  const { request, response } = changesApi.preview
  expect(request.parse({ requestId, input }).input).toEqual(input)
  for (const change of [
    { comparisonId: "invalid" },
    { action: "apply" },
    { selection: [] },
    { selection: ["unknown"] },
    { selection: Array(50_001).fill(input.id) },
    { path: "other.txt" },
    { link: { ...input.link, sessionId: randomUUID() } },
  ])
    expect(request.safeParse({ requestId, input: { ...input, ...change } }).success).toBe(false)

  const result = { mode: "100755", text: "" }
  const data = { path: "한글.txt", action: "stage", selection: "all", result }
  const envelope = { requestId, ok: true, data }
  expect(response.parse(envelope)).toEqual(envelope)
  for (const limit of ["size", "lines"]) {
    const limited = { ...envelope, data: { limit } }
    expect(response.parse(limited)).toEqual(limited)
    expect(response.safeParse({ ...envelope, data: { limit, result: null } }).success).toBe(false)
  }
  for (const change of [
    { location: "internal" },
    { scopeSha256: "proof" },
    { result: { ...result, bytes: Buffer.alloc(0) } },
    { result: { ...result, mode: "120000" } },
    { selection: [] },
  ])
    expect(response.safeParse({ ...envelope, data: { ...data, ...change } }).success).toBe(false)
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
