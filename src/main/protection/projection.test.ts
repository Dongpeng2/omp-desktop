import { hash, randomUUID } from "node:crypto"
import { expect, test } from "vitest"
import { z } from "zod"
import { checkpointApi } from "../../shared/recovery"
import { DesktopError } from "../ipc"
import { compareBlocks } from "./blocks"
import { type Plan, selectedWrites } from "./plan"
import { project, selection } from "./projection"
import type { FileRef } from "./types"

function ref(bytes: Buffer | null): FileRef {
  return bytes === null
    ? { exists: false }
    : {
        exists: true,
        size: bytes.length,
        sha256: hash("sha256", bytes),
        identity: "1:2",
        mode: 420,
      }
}

function fixture() {
  const checkpointId = randomUUID()
  const plan: Plan = {
    history: {
      sourceId: checkpointId,
      checkpointId,
      runId: randomUUID(),
      undo: false,
      indexBefore: { git: false },
      indexAfter: { git: false },
      excluded: [],
      files: [],
    },
    index: { git: false },
    files: [],
  }
  function add(
    relativePath: string,
    before: Buffer | null,
    after: Buffer | null,
    bytes = after,
    owned = true,
  ) {
    const path = { relativePath, parentIdentity: "1:1" }
    const steps = [{ id: randomUUID(), before, after, owned }]
    plan.history.files.push({ ...path, before: ref(before), after: ref(after), steps })
    plan.files.push({
      ...path,
      bytes,
      current: ref(bytes),
      comparison: compareBlocks(steps, bytes),
    })
  }
  return { plan, add }
}

const opaque = z.uuidv4().lowercase()

test("R10-AC1 생성된 바이너리는 원본 부재와 파일만 선택 가능한 상태를 전송한다", () => {
  const { plan, add } = fixture()
  const bytes = Buffer.from([0, 255, 8])
  add("새 파일", null, bytes)
  plan.history.excluded.push({
    relativePath: "연결",
    reason: "link",
    identity: "1:3",
    parentIdentity: "1:1",
  })
  const previewId = randomUUID()
  const { view, choices } = project(plan, previewId)
  const id = opaque.parse(view.changes[0]?.id)
  const revision = { size: 3, sha256: hash("sha256", bytes) }
  expect(view).toStrictEqual({
    previewId,
    undo: false,
    indexChanged: false,
    excluded: [{ path: "연결", reason: "link" }],
    conflicts: [],
    changes: [
      {
        path: "새 파일",
        id,
        before: null,
        after: revision,
        current: revision,
        binary: true,
        blocks: [],
      },
    ],
  })
  expect(choices).toEqual(new Map([[id, { id, relativePath: "새 파일", block: "file" }]]))
  checkpointApi.preview.response.parse({ requestId: randomUUID(), ok: true, data: view })
})

test("R10-AC2/3 외부 편집과 겹친 블록과 소유 불명·바이너리 충돌은 비교만 허용한다", () => {
  const { plan, add } = fixture()
  add(
    "기록",
    Buffer.from("가\r\n고정\n나"),
    Buffer.from("A\r\n추가\n고정\nB"),
    Buffer.from("A\r\n추가\n고정\n다"),
  )
  add("외부", Buffer.from("이전"), Buffer.from("현재"), undefined, false)
  add("바이너리", Buffer.from([0]), Buffer.from([1]), null)
  const { view, choices } = project(plan, randomUUID())
  expect(view.conflicts).toEqual(["기록", "외부", "바이너리"])
  const id = opaque.parse(view.changes[0]?.blocks[0]?.id)
  expect(view.changes[0]?.blocks).toStrictEqual([
    { id, beforeLine: 1, afterLine: 1, before: "가\r\n", after: "A\r\n추가\n" },
    { beforeLine: 3, afterLine: 4, before: "나", after: "B" },
  ])
  expect(view.changes[1]?.blocks).toStrictEqual([
    { beforeLine: 1, afterLine: 1, before: "이전", after: "현재" },
  ])
  expect(view.changes[2]).toMatchObject({ current: null, binary: true, blocks: [] })
  for (const change of view.changes) expect(change).not.toHaveProperty("id")
  expect([...choices.values()]).toEqual([
    { id, relativePath: "기록", block: plan.files[0]?.comparison.blocks[0]?.id },
  ])
})

test("R10-AC1/4 복원 취소의 전후 원문과 현재본을 구분하고 다른 세션의 마지막 기록을 사후본으로 대체하지 않는다", () => {
  const { plan, add } = fixture()
  plan.history.undo = true
  const before = "\uFEFF처음\r\n"
  const after = "나중\n"
  add("편집", Buffer.from(before), Buffer.from(after), Buffer.from("현재"))
  add("삭제", Buffer.alloc(0), null)
  add("재편집", Buffer.from(before), Buffer.from(after), Buffer.from("외부\n"))
  const steps = plan.history.files[2]?.steps
  const file = plan.files[2]
  if (!steps || !file) throw new Error("missing history")
  steps.push({
    id: randomUUID(),
    before: Buffer.from(after),
    after: Buffer.from("외부\n"),
    owned: false,
  })
  file.comparison = compareBlocks(steps, file.bytes)
  const { view } = project(plan, randomUUID())
  expect(view.undo).toBe(true)
  expect(view.changes[0]).toMatchObject({
    beforeText: before,
    afterText: after,
    currentText: "현재",
    current: { size: 6, sha256: hash("sha256", "현재") },
  })
  expect(view.changes[1]).toMatchObject({ beforeText: "", after: null, current: null })
  expect(view.changes[1]).not.toHaveProperty("afterText")
  expect(view.changes[2]).toMatchObject({
    after: { size: 7, sha256: hash("sha256", after) },
    currentText: "외부\n",
  })
  expect(view.changes[2]).not.toHaveProperty("afterText")
})

test("R10-AC1 미리보기 원문은 개별 64KiB·전체 1MiB까지 온전하게 표시하고 초과분은 크기와 해시만 남긴다", () => {
  const { plan, add } = fixture()
  const full = Buffer.from(`${"한".repeat(21845)}\n`)
  const large = Buffer.concat([full, Buffer.from("\n")])
  add("초과", large, null)
  for (let i = 1; i <= 16; i++) add(`삭제-${i}`, full, null)
  add("마지막", null, Buffer.from("x"))
  const { view } = project(plan, randomUUID())
  expect(view.changes[0]?.before).toEqual({ size: 65537, sha256: hash("sha256", large) })
  expect(view.changes[0]?.beforeText).toBeUndefined()
  expect(view.changes[16]?.beforeText === full.toString()).toBe(true)
  expect(view.changes[17]?.afterText).toBeUndefined()
  expect(view.changes[17]?.currentText).toBeUndefined()
  expect(view.changes[17]?.current).toEqual({ size: 1, sha256: hash("sha256", "x") })
})

test("R10-AC2 작업 중과 이후의 인덱스 변경을 각각 표시하되 동일한 인덱스는 표시하지 않는다", () => {
  const { plan } = fixture()
  function index(content: string): Plan["index"] {
    return {
      git: true,
      commonIdentity: "1:4",
      adminIdentity: "1:5",
      index: ref(Buffer.from(content)),
      entries: [],
    }
  }
  plan.history.indexBefore = index("A")
  plan.history.indexAfter = index("B")
  plan.index = index("B")
  expect(project(plan, randomUUID()).view.indexChanged).toBe(true)
  plan.history.indexBefore = index("B")
  expect(project(plan, randomUUID()).view.indexChanged).toBe(false)
  plan.index = index("C")
  expect(project(plan, randomUUID()).view.indexChanged).toBe(true)
})

test("R10-AC2 요청 순서와 무관하게 미리보기의 선택 블록과 다른 파일만 원본 순으로 복원한다", () => {
  const { plan, add } = fixture()
  const before = Buffer.from("가\n1\n나\n2\n다")
  add("편집", before, Buffer.from("A\n1\nB\n2\nC"))
  add("생성", null, Buffer.from([0]))
  const previewId = randomUUID()
  const { view, choices } = project(plan, previewId)
  const first = opaque.parse(view.changes[0]?.blocks[0]?.id)
  const last = opaque.parse(view.changes[0]?.blocks[2]?.id)
  const created = opaque.parse(view.changes[1]?.id)
  const selected = selection(choices, [created, last, first])
  expect(selected.map(({ id }) => id)).toEqual([first, last, created])
  expect(selectedWrites(plan, previewId, selected)).toMatchObject([
    {
      relativePath: "편집",
      after: Buffer.from("가\n1\nB\n2\n다"),
      actor: { changeIds: [first, last], restoreId: previewId },
    },
    { relativePath: "생성", after: null, actor: { changeIds: [created], restoreId: previewId } },
  ])
})

test("R10-AC3 다른 미리보기·알 수 없는 ID·중복·파일과 하위 블록 동시 선택·빈 선택을 모두 거부한다", () => {
  const { plan, add } = fixture()
  add("수정", Buffer.from("전"), Buffer.from("후"))
  const stale = project(plan, randomUUID()).view.changes[0]
  const { view, choices } = project(plan, randomUUID())
  const file = opaque.parse(view.changes[0]?.id)
  const block = opaque.parse(view.changes[0]?.blocks[0]?.id)
  for (const ids of [
    [opaque.parse(stale?.id)],
    [opaque.parse(stale?.blocks[0]?.id)],
    [file, randomUUID()],
    [block, block],
    [file, block],
    [block, file],
    [],
  ]) {
    expect(() => selection(choices, ids)).toThrow(new DesktopError("invalid"))
  }
  expect(selection(choices, [file])).toEqual([{ id: file, relativePath: "수정", block: "file" }])
})
