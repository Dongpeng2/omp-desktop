import { assert, expect, test } from "vitest"
import { compareBlocks, restoreBlocks } from "./blocks"
import type { Comparison } from "./types"

function blockId(blocks: Comparison["blocks"], index: number) {
  const block = blocks[index]
  assert.isDefined(block)
  return block.id
}

function edit(id: string, before: string, after: string, owned = true) {
  return { id, before: Buffer.from(before), after: Buffer.from(after), owned }
}

test("두 블록 중 선택한 원본만 복원하고 BOM·혼합 개행·끝 개행 부재를 보존한다", () => {
  const step = edit("a", "\uFEFF첫째\r\n둘째\n기존", "\uFEFF수정\n둘째\n추가\r\n결과")
  const { blocks, file, binary } = compareBlocks([step], step.after)
  expect(file).toBe(true)
  expect(binary).toBe(false)
  expect(blocks).toMatchObject([
    {
      stepId: "a",
      beforeLine: 1,
      afterLine: 1,
      before: "\uFEFF첫째\r\n",
      after: "\uFEFF수정\n",
      eligible: true,
    },
    {
      stepId: "a",
      beforeLine: 3,
      afterLine: 3,
      before: "기존",
      after: "추가\r\n결과",
      eligible: true,
    },
  ])
  expect(restoreBlocks([step], step.after, [blockId(blocks, 1)])).toEqual(
    Buffer.from("\uFEFF수정\n둘째\n기존"),
  )
  expect(restoreBlocks([step], step.after, ["file"])).toEqual(step.before)
})

test("부재·빈 파일·바이너리·지원하지 않는 인코딩은 사후 원본과 일치할 때 파일 단위로만 복원한다", () => {
  const empty = Buffer.alloc(0)
  for (const [before, after, binary] of [
    [null, empty, false],
    [empty, null, false],
    [null, Buffer.from("새 파일"), false],
    [Buffer.from("삭제"), null, false],
    [Buffer.from([1, 0, 2]), Buffer.from("변경"), true],
    [Buffer.from([1, 2, 3]), empty, true],
    [empty, Buffer.from([0xc0, 0xaf]), true],
  ] as const) {
    const steps = [{ id: "a", before, after, owned: true }]
    expect(compareBlocks(steps, after)).toEqual({ file: true, binary, blocks: [] })
    expect(restoreBlocks(steps, after, ["file"])).toEqual(before)
    expect(compareBlocks(steps, before).file).toBe(false)
    expect(() => restoreBlocks(steps, before, ["file"])).toThrow("conflict")
  }
})

test("다른 세션·호출 사이의 간극·이후 편집을 건너 원래 순서의 소유 블록만 선택한다", () => {
  const steps = [
    edit("z", "처음\n간격\n외부\n끝", "처음\n삽입\n간격\n외부\n끝"),
    edit("other", "처음\n삽입\n간격\n외부\n끝", "처음\n삽입\n간격\n타 세션\n끝", false),
    edit("a", "사이\n처음\n삽입\n간격\n타 세션\n끝", "사이\n처음\n삽입\n간격\n타 세션\n새 끝"),
  ]
  const current = Buffer.from("사이\n처음\n삽입\n현재\n타 세션\n새 끝")
  const { blocks, file } = compareBlocks(steps, current)
  expect(file).toBe(false)
  expect(blocks).toMatchObject([
    { stepId: "z", eligible: true, beforeLine: 2, afterLine: 2, before: "", after: "삽입\n" },
    { stepId: "other", eligible: false, after: "타 세션\n" },
    { stepId: "a", eligible: true, beforeLine: 6, afterLine: 6, after: "새 끝" },
  ])
  const [first, other, last] = blocks.map((block) => block.id) as [string, string, string]
  expect(restoreBlocks(steps, current, [last])).toEqual(
    Buffer.from("사이\n처음\n삽입\n현재\n타 세션\n끝"),
  )
  expect(restoreBlocks(steps, current, [first, last])).toEqual(
    Buffer.from("사이\n처음\n현재\n타 세션\n끝"),
  )
  for (const selection of [
    ["file"],
    [first, other],
    ["file", last],
    [first, first],
    [],
    ["unknown"],
  ]) {
    expect(() => restoreBlocks(steps, current, selection)).toThrow(/^(invalid|conflict)$/)
  }
})

test("반복 행의 어느 쪽인지 모호해진 변경만 차단하고 떨어진 블록은 복원한다", () => {
  const step = edit("one", "시작\n원래\n중간\n끝", "시작\n결과\n중간\n바뀐 끝")
  const current = Buffer.from("시작\n결과\n결과\n중간\n바뀐 끝")
  const { blocks } = compareBlocks([step], current)
  expect(blocks.map((block) => block.eligible)).toEqual([false, true])
  expect(() => restoreBlocks([step], current, [blockId(blocks, 0)])).toThrow("conflict")
  expect(restoreBlocks([step], current, [blockId(blocks, 1)])).toEqual(
    Buffer.from("시작\n결과\n결과\n중간\n끝"),
  )
  const duplicate = edit("copy", "같음\n같음\n", "같음\n")
  const preview = compareBlocks([duplicate], duplicate.after)
  expect(preview.blocks).toMatchObject([{ eligible: false }])
  expect(restoreBlocks([duplicate], duplicate.after, ["file"])).toEqual(duplicate.before)
})

test("같은 행 재편집과 원상복귀된 간극은 비교만 하며 다른 행은 남긴다", () => {
  const first = edit("one", "기존\n둘째\n끝", "결과\n둘째\n끝")
  const again = edit("two", "결과\n둘째\n끝", "재수정\n둘째\n마지막")
  const steps = [first, again]
  const { file, blocks } = compareBlocks(steps, again.after)
  expect(file).toBe(false)
  expect(blocks.map((block) => block.eligible)).toEqual([false, false, true])
  expect(() => restoreBlocks(steps, again.after, [blockId(blocks, 0), blockId(blocks, 1)])).toThrow(
    "conflict",
  )
  expect(restoreBlocks(steps, again.after, [blockId(blocks, 2)])).toEqual(
    Buffer.from("재수정\n둘째\n끝"),
  )
  const external = edit("another", "외부\n둘째\n끝", "결과\n둘째\n끝", false)
  const interrupted = [first, external]
  const current = first.after
  expect(compareBlocks(interrupted, current).blocks.map((block) => block.eligible)).toEqual([
    false,
    false,
  ])
  expect(() => restoreBlocks(interrupted, current, ["file"])).toThrow("conflict")
  const duplicate = [first, { ...again, id: first.id }]
  expect(() => restoreBlocks(duplicate, current, [blockId(blocks, 2)])).toThrow("invalid")
  expect(() => compareBlocks(duplicate, again.after)).toThrow("invalid")
})

test("삭제한 줄은 간격이 그대로일 때만 삽입하고 끝 개행 없는 원본에 외부 줄을 붙이지 않는다", () => {
  const step = edit("a", "머리\n위\r\n삭제\n아래\n끝", "머리\n위\r\n아래\n추가\n")
  const current = Buffer.from("앞\n머리\n위\r\n아래\n추가\n사용자\n")
  const { blocks } = compareBlocks([step], current)
  expect(blocks).toMatchObject([
    { beforeLine: 3, afterLine: 3, before: "삭제\n", after: "", eligible: true },
    { beforeLine: 5, afterLine: 4, before: "끝", after: "추가\n", eligible: false },
  ])
  expect(restoreBlocks([step], current, [blockId(blocks, 0)])).toEqual(
    Buffer.from("앞\n머리\n위\r\n삭제\n아래\n추가\n사용자\n"),
  )
  const occupied = Buffer.from("머리\n위\r\n다른 삽입\n아래\n추가\n")
  expect(() => restoreBlocks([step], occupied, [blockId(blocks, 0)])).toThrow("conflict")
  expect(() => restoreBlocks([step], current, [blockId(blocks, 1)])).toThrow("conflict")
})

test("서로 교차하는 행의 출처는 추측하지 않고 그 밖의 블록만 역적용한다", () => {
  const step = edit("one", "가\n나\n다\n라\n마", "첫\n나\n다\n라\n끝")
  const current = Buffer.from("나\n첫\n다\n라\n끝")
  const { blocks } = compareBlocks([step], current)
  expect(blocks.map((block) => block.eligible)).toEqual([false, true])
  expect(restoreBlocks([step], current, [blockId(blocks, 1)])).toEqual(
    Buffer.from("나\n첫\n다\n라\n마"),
  )
})

test("같은 내용이 남아도 앞뒤 문맥이 복제되어 위치를 확정할 수 없으면 막는다", () => {
  const step = edit("one", "위\n이전\n아래\n", "위\n결과\n아래\n")
  const id = blockId(compareBlocks([step], step.after).blocks, 0)
  const current = Buffer.from("위\n외부\n아래\n위\n결과\n아래\n")
  expect(compareBlocks([step], current).blocks[0]?.eligible).toBe(false)
  expect(() => restoreBlocks([step], current, [id])).toThrow("conflict")
})

test("여러 호출의 추가·삭제를 선택 순서와 무관하게 되돌리고 CR·CRLF 경계를 유지한다", () => {
  const steps = [
    edit("second-half", "시작\r첫\r\n둘\n셋\r끝", "시작\r첫\r\n둘\n셋\r추가\r\n끝"),
    edit("first-half", "시작\r첫\r\n둘\n셋\r추가\r\n끝", "시작\r둘\n셋\r추가\r\n끝"),
  ] as const
  const current = steps[1].after
  const { blocks, file } = compareBlocks(steps, current)
  expect(blocks).toMatchObject([
    { beforeLine: 5, afterLine: 5, before: "", after: "추가\r\n", eligible: true },
    { beforeLine: 2, afterLine: 2, before: "첫\r\n", after: "", eligible: true },
  ])
  expect(file).toBe(true)
  const ids = blocks.map((block) => block.id)
  for (const selection of [ids, [...ids].reverse(), ["file"]]) {
    expect(restoreBlocks(steps, current, selection)).toEqual(steps[0].before)
  }
})

test("복원으로 BOM이 본문으로 이동하거나 서로 다른 개행이 합쳐지면 쓰지 않는다", () => {
  const bom = edit("a", "\uFEFF기존\n끝", "수정\n끝")
  const cr = edit("b", "위\n\n원본\n끝", "위\n수정\n끝")
  for (const [step, current] of [
    [bom, Buffer.from("머리\n수정\n끝")],
    [cr, Buffer.from("위\r수정\n끝")],
  ] as const) {
    const id = blockId(compareBlocks([step], step.after).blocks, 0)
    expect(compareBlocks([step], current).blocks[0]?.eligible).toBe(false)
    expect(() => restoreBlocks([step], current, [id])).toThrow("conflict")
  }
})
