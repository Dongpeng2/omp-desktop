import { createHash } from "node:crypto"
import { expect, it } from "vitest"
import { DesktopError } from "../ipc"
import { chosen, parseChanges, SelectionLimit } from "./selection"

function patch(before: Buffer, after: Buffer, body: string) {
  function oid(bytes: Buffer) {
    return createHash("sha1")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex")
      .slice(0, 7)
  }
  return Buffer.from(
    `diff --git a/a b/b\nindex ${oid(before)}..${oid(after)} 100644\n--- a/a\n+++ b/b\n${body}`,
  )
}

it("R09-AC1 부분 선택으로 각 원문보다 커지는 결과도 바이트와 줄 한도를 넘지 않는다", () => {
  const max = 1024 * 1024
  function combine(old: string, addition: string, prefix: number, extra: number) {
    const before = Buffer.from(old + "=\n")
    const after = Buffer.from("=\n" + addition)
    return chosen(
      before,
      after,
      [
        { before: { at: 0, count: prefix }, after: { at: 0, count: 0 } },
        { before: { at: prefix + 1, count: 0 }, after: { at: 1, count: extra } },
      ],
      new Set([1]),
    )
  }
  const old = "a".repeat(max - 8) + "\n"
  expect(combine(old, "가!\n", 1, 1).length).toBe(max)
  expect(() => combine(old, "가!!\n", 1, 1)).toThrow(new SelectionLimit("size"))
  const lines = "a\n".repeat(49_998)
  expect(combine(lines, "b\n", 49_998, 1).toString()).toBe(lines + "=\nb\n")
  expect(() => combine(lines, "b\nc\n", 49_998, 2)).toThrow(new SelectionLimit("lines"))
})

it("separates contiguous edits in one hunk even with repeated context", () => {
  const before = Buffer.from("a\nb\nb\nc\n")
  const after = Buffer.from("A\nA\nb\nb\nC\n")
  const stdout = patch(before, after, "@@ -1,4 +1,5 @@\n-a\n+A\n+A\n b\n b\n-c\n+C\n")
  expect(parseChanges(before, after, stdout)).toEqual([
    { before: { at: 0, count: 1 }, after: { at: 0, count: 2 } },
    { before: { at: 3, count: 1 }, after: { at: 4, count: 1 } },
  ])
})

it("reconstructs every subset across six and seven unchanged lines", () => {
  const six = "b\n".repeat(6)
  const seven = "b\n".repeat(7)
  const before = Buffer.from(`${six}x\n${seven}last\n`)
  const after = Buffer.from(`first\n${six}y\n${seven}`)
  const stdout = patch(
    before,
    after,
    `@@ -1,10 +1,11 @@\n+first\n${" b\n".repeat(6)}-x\n+y\n${" b\n".repeat(3)}` +
      `@@ -12,4 +13,3 @@ b\n${" b\n".repeat(3)}-last\n`,
  )
  const changes = parseChanges(before, after, stdout)
  for (let mask = 0; mask < 8; mask++) {
    const selection = new Set([0, 1, 2].filter((i) => mask & (1 << i)))
    const expected = `${mask & 1 ? "first\n" : ""}${six}${mask & 2 ? "y" : "x"}\n${seven}${mask & 4 ? "" : "last\n"}`
    expect(chosen(before, after, changes, selection)).toEqual(Buffer.from(expected))
  }
})

it("rejects the entire selection if any block number is invalid", () => {
  const before = Buffer.from("x\n")
  const after = Buffer.from("y\n")
  const changes = parseChanges(before, after, patch(before, after, "@@ -1 +1 @@\n-x\n+y\n"))
  for (const bad of [-1, 1, 0.5, Number.NaN]) {
    expect(() => chosen(before, after, changes, new Set([0, bad]))).toThrow(
      new DesktopError("unsupported"),
    )
  }
})

it("rejects a transformed blob ID on either side and unexpected file headers", () => {
  const before = Buffer.from("a\r\nb\n")
  const after = Buffer.from("a\r\nc\n")
  const body = "@@ -1,2 +1,2 @@\n a\r\n-b\n+c\n"
  const good = patch(before, after, body)
  for (const bad of [
    patch(Buffer.from("a\nb\n"), after, body),
    patch(before, Buffer.from("a\nc\n"), body),
    Buffer.from(good.toString().replace("100644", "100755")),
    Buffer.from(good.toString().replace("a/a", "a/x")),
    Buffer.from(good.toString().replace("--- a/a", "--- /dev/null")),
    Buffer.from("Binary files a and b differ\n"),
  ]) {
    expect(() => parseChanges(before, after, bad)).toThrow(new DesktopError("unsupported"))
  }
})

const marker = "\\ No newline at end of file\n"

it.each([
  ["", "a\n", "@@ -0,0 +1 @@\n+a\n"],
  ["a\n", "", "@@ -1 +0,0 @@\n-a\n"],
  ["a\n", "a\nb\n", "@@ -1,0 +2 @@\n+b\n"],
  ["a\nb\n", "b\n", "@@ -1 +0,0 @@\n-a\n"],
  ["a", "a\n", `@@ -1 +1 @@\n-a\n${marker}+a\n`],
  ["a\n", "a", `@@ -1 +1 @@\n-a\n+a\n${marker}`],
  ["x", "y", `@@ -1 +1 @@\n-x\n${marker}+y\n${marker}`],
  ["\uFEFF가\r\n나", "\uFEFF가\n나", `@@ -1,2 +1,2 @@\n-\uFEFF가\r\n+\uFEFF가\n 나\n${marker}`],
])("preserves exact bytes from %j to %j", (from, to, body) => {
  const before = Buffer.from(from)
  const after = Buffer.from(to)
  const changes = parseChanges(before, after, patch(before, after, body))
  expect(chosen(before, after, changes, new Set([0]))).toEqual(after)
})

it("ignores a byte-truncated function label without treating it as source text", () => {
  const before = Buffer.from("a\n")
  const after = Buffer.from("b\n")
  const stdout = patch(before, after, "@@ -1 +1 @@ x\n-a\n+b\n")
  stdout[stdout.lastIndexOf("x")] = 0xe2
  expect(parseChanges(before, after, stdout)).toEqual([
    { before: { at: 0, count: 1 }, after: { at: 0, count: 1 } },
  ])
})

it("rejects tampered context, old or new bytes, and missing or misplaced end markers", () => {
  const before = Buffer.from("abc\r\nold")
  const after = Buffer.from("abc\r\nnew\n")
  const body = `@@ -1,2 +1,2 @@\n abc\r\n-old\n${marker}+new\n`
  for (const bad of [
    body.replace("\r", ""),
    body.replace("abc", "abd"),
    body.replace("old", "0ld"),
    body.replace("new", "nex"),
    body.replace(marker, ""),
    body.replace(" No", " no"),
    body.replace("-old\n", `${marker}-old\n`),
    body.slice(0, -1),
    body + marker,
  ]) {
    expect(() => parseChanges(before, after, patch(before, after, bad))).toThrow(
      new DesktopError("unsupported"),
    )
  }
})

it("rejects missing, overlapping, reversed, miscounted and inconsistent ranges", () => {
  const before = Buffer.from("a\nb\nc\nd\ne\n")
  const after = Buffer.from("A\nb\nC\nd\nE\n")
  const first = "@@ -1 +1 @@\n-a\n+A\n"
  const middle = "@@ -3 +3 @@\n-c\n+C\n"
  const last = "@@ -5 +5 @@\n-e\n+E\n"
  for (const bad of [
    middle + last,
    first + last,
    first + middle,
    first + middle + middle + last,
    first + last + middle,
    first.replace("-1", "-0") + middle + last,
    first.replace("+1", "+1,2") + middle + last,
    first.replace("-a\n+A\n", "+A\n-a\n") + middle + last,
    `${first}@@ -2 +2 @@\n b\n${middle}${last}`,
    `${first}@@ -2 +2 @@\n-b\n+b\n${middle}${last}`,
    `${first}${middle}${last}@@ -6,0 +6,0 @@\n`,
  ]) {
    expect(() => parseChanges(before, after, patch(before, after, bad))).toThrow(
      new DesktopError("unsupported"),
    )
  }
})

it("accepts empty output only for identical bytes", () => {
  const a = Buffer.from("a\n")
  const empty = Buffer.alloc(0)
  expect(parseChanges(empty, empty, empty)).toEqual([])
  expect(parseChanges(a, a, empty)).toEqual([])
  expect(() => parseChanges(a, empty, empty)).toThrow(new DesktopError("unsupported"))
  expect(() => parseChanges(a, a, patch(a, a, "@@ -1 +1 @@\n-a\n+a\n"))).toThrow(
    new DesktopError("unsupported"),
  )
})

it("requires bounded plain UTF-8 even when the file would appear unchanged", () => {
  const empty = Buffer.alloc(0)
  for (const bad of [
    Buffer.from([0x61, 0xc3]),
    Buffer.from("x\0"),
    Buffer.from("\f"),
    Buffer.from("x\ry"),
    Buffer.from("x\r"),
    Buffer.from("\u007F"),
    Buffer.from("\u0085"),
    Buffer.from("\u061C"),
    Buffer.from("\u202E"),
    Buffer.from("\u2068"),
    Buffer.alloc(1024 * 1024 + 1, 97),
    Buffer.from(`${"\n".repeat(50_000)}x`),
  ]) {
    expect(() => parseChanges(bad, bad, empty)).toThrow(new DesktopError("unsupported"))
  }
  for (const valid of [
    Buffer.from("\t가\r\n\uFFFD"),
    Buffer.alloc(1024 * 1024, 97),
    Buffer.from("\n".repeat(50_000)),
  ]) {
    expect(parseChanges(valid, valid, empty)).toEqual([])
  }
})
