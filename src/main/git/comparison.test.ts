import { createHash, randomUUID } from "node:crypto"
import type { BigIntStats } from "node:fs"
import { expect, it, vi } from "vitest"
import type { GitSide } from "../../shared/changes"
import { DesktopError } from "../ipc"
import { candidate } from "./candidate"
import { capture } from "./capture"
import { compare } from "./compare"
import { Comparison, type Version } from "./comparison"
import { decodeIndex } from "./flags"
import { Review } from "./review"

vi.mock("./capture", () => ({ capture: vi.fn() }))
vi.mock("./compare", () => ({ compare: vi.fn() }))

function file(text: string, mode: "100644" | "100755" = "100644"): NonNullable<Version> {
  return { mode, bytes: Buffer.from(text) }
}

function block(blocks: Comparison["blocks"], index: number) {
  const change = blocks[index]
  if (!change) throw new Error(`Missing block ${index}`)
  return change
}

const changes = Buffer.from(
  "diff --git a/a b/b\nindex 85baf9b..f594e91 100644\n--- a/a\n+++ b/b\n" +
    "@@ -1,3 +1,3 @@\n-a\r\n+A\r\n b\r\n-c\n\\ No newline at end of file\n+C\n\\ No newline at end of file\n",
)

// 디스크 조사와 Git 출력만 합성한다. 비교·선택·인덱스 후보는 실제 메모리 경로를 거친다.
async function openReview(side: GitSide, before: Version, after: Version, patch = changes) {
  const path = "src/한글.txt"
  const index = side === "staged" ? after : before
  const work = side === "staged" ? file("별도 편집") : after
  const { bytes } = candidate({
    format: "sha1",
    original: undefined,
    path: index ? path : "other",
    desired: index ?? file(""),
  })
  const stat = { dev: 1n, ino: 2n, mtimeNs: 100n } as BigIntStats
  const delta = !before ? "added" : !after ? "deleted" : "modified"
  const entry = {
    head: side === "staged" ? before : index,
    index,
    work,
    workStat: work ? stat : undefined,
    flags: index ? (decodeIndex(bytes, "sha1")[0] ?? null) : null,
    changes: side === "untracked" ? { untracked: true as const } : { [side]: delta },
  }
  const root = { displayPath: "root", identity: "1:1", rootKey: "root" }
  const source = {
    workspace: root,
    repository: root,
    folder: "private",
    revision: 1,
    check: vi.fn(),
  }
  vi.mocked(capture).mockImplementation(async (_, desired) => ({
    format: "sha1" as const,
    ref: undefined,
    oid: undefined,
    proof: "proof",
    rootIdentity: root.identity,
    location: {
      common: "private",
      commonIdentity: "1:3",
      admin: "private",
      adminIdentity: "1:3",
      database: "1:4",
      config: "config",
      head: "head",
      index: "index",
      noRefs: false,
    },
    original: { stat, bytes, stamp: "original" },
    entries: new Map([[path, entry]]),
    originals: source.check,
    target: desired
      ? {
          oid: createHash("sha1")
            .update(`blob ${desired.bytes.length}\0`)
            .update(desired.bytes)
            .digest("hex"),
          path: "internal",
          fanIdentity: null,
          packs: null,
          stat: undefined,
        }
      : undefined,
  }))
  vi.mocked(compare).mockImplementation(async (_, a, b) => new Comparison(a, b, patch))
  const review = new Review()
  const link = { projectId: randomUUID(), workspaceId: randomUUID() }
  const { files, revision } = await review.list(source, link)
  const id = files[0]?.id
  if (!id) throw new Error("Missing file")
  const request = { link, revision, id, side }
  const { comparisonId, blocks } = await review.diff(source, request)
  return { review, source, request: { ...request, comparisonId }, blocks }
}

it("R09-AC1 부분 Unstage는 나머지 변경을 보존하고 비교를 한 번만 사용한다", async () => {
  const { review, source, request, blocks } = await openReview(
    "staged",
    file("a\r\nb\r\nc", "100755"),
    file("A\r\nb\r\nC", "100755"),
  )
  const first = block(blocks, 0).id
  const input = { ...request, action: "unstage" as const, selection: [first] }
  const pending = review.preview(source, input)
  input.selection[0] = block(blocks, 1).id
  await expect(review.preview(source, input)).rejects.toThrow("stale")
  await expect(pending).resolves.toStrictEqual({
    path: "src/한글.txt",
    action: "unstage",
    selection: [first],
    result: { mode: "100755", text: "a\r\nb\r\nC" },
  })
})

it("R09-AC1 부분 Stage는 선택한 블록과 원래 인덱스의 나머지 줄을 합친다", async () => {
  const { review, source, request, blocks } = await openReview(
    "unstaged",
    file("a\r\nb\r\nc"),
    file("A\r\nb\r\nC"),
  )
  const selection = [block(blocks, 0).id]
  const pending = review.preview(source, { ...request, action: "stage", selection })
  await expect(pending).resolves.toEqual({
    path: "src/한글.txt",
    action: "stage",
    selection,
    result: { mode: "100644", text: "A\r\nb\r\nc" },
  })
})

it("R09-AC2 작업 파일에서 선택한 변경만 인덱스 원문으로 되돌려 보고 비교를 소모한다", async () => {
  const { review, source, request, blocks } = await openReview(
    "unstaged",
    file("a\r\nb\r\nc", "100644"),
    file("A\r\nb\r\nC", "100644"),
  )
  const first = block(blocks, 0).id
  const input = { ...request, action: "revert" as const, selection: [first] }
  const pending = review.preview(source, input)
  input.selection[0] = block(blocks, 1).id
  await expect(pending).resolves.toStrictEqual({
    path: "src/한글.txt",
    action: "revert",
    selection: [first],
    result: { mode: "100644", text: "a\r\nb\r\nC" },
  })
  await expect(review.plan(source, { ...input, action: "stage" })).rejects.toThrow("stale")
})

it("R09-AC1 일부 선택 초과는 재확인 후 별도 분류하며 원본 변경이 우선한다", async () => {
  const large = "A".repeat(526_000)
  const tail = "B".repeat(526_000)
  const before = file(large + "\n=\n")
  const after = file("=\n" + tail + "\n")
  function oid({ bytes }: NonNullable<Version>) {
    return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
  }
  const patch = Buffer.from(
    `diff --git a/a b/b\nindex ${oid(before)}..${oid(after)} 100644\n--- a/a\n+++ b/b\n@@ -1,2 +1,2 @@\n-${large}\n =\n+${tail}\n`,
  )
  for (const [action, changed] of [
    ["stage", false],
    ["stage", true],
    ["revert", false],
    ["revert", true],
  ] as const) {
    const { review, source, request, blocks } = await openReview("unstaged", before, after, patch)
    if (changed)
      source.check.mockImplementation(() => {
        throw new DesktopError("stale")
      })
    const selected = {
      ...request,
      action,
      selection: [block(blocks, action === "stage" ? 1 : 0).id],
    }
    if (changed) await expect(review.preview(source, selected)).rejects.toThrow("stale")
    else await expect(review.preview(source, selected)).resolves.toEqual({ limit: "size" })
    await expect(review.preview(source, selected)).rejects.toThrow("stale")
  }
})

it("R09-AC1 전체 Stage 결과에서 빈 파일 추가와 삭제를 구별한다", async () => {
  const empty = file("")
  const patch = Buffer.alloc(0)
  const add = await openReview("untracked", null, empty, patch)
  const stage = { action: "stage", selection: "all" } as const
  await expect(add.review.preview(add.source, { ...add.request, ...stage })).resolves.toEqual({
    path: "src/한글.txt",
    ...stage,
    result: { mode: "100644", text: "" },
  })
  const remove = await openReview("unstaged", empty, null, patch)
  await expect(
    remove.review.preview(remove.source, { ...remove.request, ...stage }),
  ).resolves.toEqual({ path: "src/한글.txt", ...stage, result: null })
})

it("R09-AC1 미리보기를 다시 대조하는 동안 목록 세대가 바뀌면 결과를 폐기한다", async () => {
  const { review, source, request } = await openReview(
    "unstaged",
    file("a\r\nb\r\nc"),
    file("A\r\nb\r\nC"),
  )
  const preview = review.preview(source, { ...request, action: "stage", selection: "all" })
  await Promise.all([expect(preview).rejects.toThrow("stale"), review.list(source, request.link)])
})

it("R09-AC1 잘못된 방향·다른 비교의 블록·부분 모드 변경은 거부 후 새 비교가 필요하다", async () => {
  for (const reason of ["direction", "foreign", "mode"]) {
    const { review, source, request, blocks } = await openReview(
      "unstaged",
      file("a\r\nb\r\nc"),
      file("A\r\nb\r\nC", reason === "mode" ? "100755" : "100644"),
    )
    const action = reason === "direction" ? "unstage" : "stage"
    const selection = [reason === "foreign" ? randomUUID() : block(blocks, 0).id]
    await expect(review.preview(source, { ...request, action, selection })).rejects.toThrow(
      reason === "mode" ? "unsupported" : "invalid",
    )
    await expect(
      review.preview(source, { ...request, action: "stage", selection: "all" }),
    ).rejects.toThrow("stale")
  }
})

it("unstages only the displayed blocks without recomputing their boundaries", () => {
  const head = file("a\r\nb\r\nc"),
    index = file("A\r\nb\r\nC")
  const review = new Comparison(head, index, changes)
  const { revision, blocks } = review
  const first = block(blocks, 0).id
  const last = block(blocks, 1).id
  expect(review.select(revision, [first], "unstage")).toEqual(file("a\r\nb\r\nC"))
  expect(review.select(revision, [last], "unstage")).toEqual(file("A\r\nb\r\nc"))
  expect(review.select(revision, [last, first], "unstage")).toEqual(head)
  expect(() => review.select(revision, [last, last], "unstage")).toThrow(
    new DesktopError("invalid"),
  )
  expect(review.consume(revision, "all", "unstage")).toEqual(head)
  expect(() => review.consume(revision, [first], "stage")).toThrow(new DesktopError("stale"))
})
it("previews separate edits on the same index but consumes the comparison only once", () => {
  const comparison = new Comparison(
    file("a\r\nb\r\nc", "100755"),
    file("A\r\nb\r\nC", "100755"),
    changes,
  )
  const { revision, blocks } = comparison
  const first = [block(blocks, 0).id]
  const last = [block(blocks, 1).id]
  expect(comparison.select(revision, first)).toEqual(file("A\r\nb\r\nc", "100755"))
  expect(comparison.select(revision, last)).toEqual(file("a\r\nb\r\nC", "100755"))
  expect(comparison.consume(revision, last)).toEqual(file("a\r\nb\r\nC", "100755"))
  expect(() => comparison.select(revision, first)).toThrow(new DesktopError("stale"))
  expect(() => comparison.consume(revision, "all")).toThrow(new DesktopError("stale"))
})

it("rejects empty, repeated, unknown and foreign IDs even for identical comparisons", () => {
  const before = file("a\r\nb\r\nc")
  const after = file("A\r\nb\r\nC")
  const comparison = new Comparison(before, after, changes)
  const other = new Comparison(before, after, changes)
  const { revision, blocks } = comparison
  expect(() => comparison.select(other.revision, "all")).toThrow(new DesktopError("stale"))
  const first = block(blocks, 0).id
  const foreign = block(other.blocks, 1).id
  for (const ids of [[], [first, first], [first, "unknown"], [first, foreign]]) {
    expect(() => comparison.select(revision, ids)).toThrow(new DesktopError("invalid"))
  }
  expect(() => comparison.consume(revision, [first, "unknown"])).toThrow(
    new DesktopError("invalid"),
  )
})

it("keeps displayed IDs bound to their original ranges", () => {
  const comparison = new Comparison(file("a\r\nb\r\nc"), file("A\r\nb\r\nC"), changes)
  const { revision, blocks } = comparison
  const first = block(blocks, 0)
  const id = first.id
  Reflect.set(first, "id", "replacement")
  Reflect.set(first.before, "count", 0)
  Reflect.set(blocks, 0, blocks[1])
  expect(() => comparison.select(revision, ["replacement"])).toThrow(new DesktopError("invalid"))
  expect(comparison.consume(revision, [id])).toEqual(file("A\r\nb\r\nc"))
})

it("distinguishes metadata-only actions from unchanged entries even without a diff", () => {
  const empty = Buffer.alloc(0)
  const pairs: [Version, Version][] = [
    [null, file("")],
    [file(""), null],
    [file("same"), file("same", "100755")],
  ]
  for (const [before, after] of pairs) {
    const comparison = new Comparison(before, after, empty)
    expect(() => comparison.select(comparison.revision, [])).toThrow(new DesktopError("invalid"))
    expect(comparison.consume(comparison.revision, "all")).toEqual(after)
  }
  expect(() => new Comparison(null, null, empty)).toThrow(new DesktopError("invalid"))
  expect(() => new Comparison(file("same"), file("same"), empty)).toThrow(
    new DesktopError("invalid"),
  )
})

it("requires all edits for a mode change and resolves a selected deletion to absence", () => {
  const after = file("A\r\nb\r\nC", "100755")
  const comparison = new Comparison(file("a\r\nb\r\nc"), after, changes)
  const { revision, blocks } = comparison
  expect(() => comparison.select(revision, [block(blocks, 0).id])).toThrow(
    new DesktopError("unsupported"),
  )
  expect(comparison.select(revision, "all")).toEqual(after)
  expect(comparison.consume(revision, blocks.map(({ id }) => id).reverse())).toEqual(after)

  const deletion = new Comparison(
    file("x\n"),
    null,
    Buffer.from(
      "diff --git a/a b/b\nindex 587be6b..e69de29 100644\n--- a/a\n+++ b/b\n@@ -1 +0,0 @@\n-x\n",
    ),
  )
  expect(deletion.consume(deletion.revision, [block(deletion.blocks, 0).id])).toBeNull()
})

it("binds the original modes and buffers rather than mutable caller-owned entries", () => {
  const before = file("a\r\nb\r\nc")
  const after = file("A\r\nb\r\nC")
  const comparison = new Comparison(before, after, changes)
  before.mode = "100755"
  after.mode = "100755"
  after.bytes = Buffer.from("replacement")
  const { revision, blocks } = comparison
  expect(comparison.select(revision, [block(blocks, 0).id])).toEqual(file("A\r\nb\r\nc"))
  expect(comparison.consume(revision, "all")).toEqual(file("A\r\nb\r\nC"))
})

it.each(["before", "after"] as const)("rejects changes to the %s bytes after a preview", (side) => {
  const source = { before: file("a\r\nb\r\nc"), after: file("A\r\nb\r\nC") }
  const comparison = new Comparison(source.before, source.after, changes)
  const { revision, blocks } = comparison
  expect(comparison.select(revision, "all")).toEqual(file("A\r\nb\r\nC"))
  source[side].bytes[0] = 120
  expect(() => comparison.select(revision, [block(blocks, 1).id])).toThrow(
    new DesktopError("conflict"),
  )
  expect(() => comparison.consume(revision, "all")).toThrow(new DesktopError("conflict"))
})
