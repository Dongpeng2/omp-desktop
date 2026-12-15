import { expect, it } from "vitest"
import { DesktopError } from "../ipc"
import { Comparison, type Version } from "./comparison"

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
