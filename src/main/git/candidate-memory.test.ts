import { createHash } from "node:crypto"
import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { candidate } from "./candidate"
import { decodeRawIndex } from "./flags"

const add = {
  original: undefined,
  path: "ab",
  format: "sha1" as const,
  desired: { mode: "100644", bytes: Buffer.alloc(0) },
}

function signed(...parts: Buffer[]) {
  const body = Buffer.concat(parts)
  return Buffer.concat([body, createHash("sha1").update(body).digest()])
}

test("R09-AC1 빈 파일 추가: stat·단계는 0이고 8바이트 경계에서도 종료 패딩을 쓴다", () => {
  const result = candidate(add)
  const oid = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
  expect(result.oid).toBe(oid)
  expect(result.bytes).toEqual(
    signed(
      Buffer.from("444952430000000200000001", "hex"),
      Buffer.alloc(24),
      Buffer.from("000081a4", "hex"),
      Buffer.alloc(12),
      Buffer.from(oid, "hex"),
      Buffer.from("00026162", "hex"),
      Buffer.alloc(8),
    ),
  )
})

test("R09-AC1 SHA-256 UTF-8 바이트 순서로 삽입하고 0xfff 길이와 한글 패딩을 구분한다", () => {
  const component = "한".repeat(200)
  const long = `${`${component}/`.repeat(7)}한`
  const names = ["a-b", "a.b", "a/b", long, "\uE000", "𐀀"]
  let original: Buffer | undefined
  for (const path of names.toReversed()) {
    const result = candidate({ ...add, format: "sha256", original, path })
    original = result.bytes
  }
  if (!original) throw new Error("missing index")
  const { entries, raw } = decodeRawIndex(original, "sha256")
  expect(entries.map((entry) => entry.relativePath)).toEqual(names)
  const record = raw[names.indexOf(long)]
  expect(record?.readUInt16BE(72)).toBe(0xfff)
  expect(record?.length).toBe(4288)
})

test("R09-AC1 마지막 추가 예정 파일의 전체 Stage는 v2로 낮추고 출력 버퍼를 격리한다", () => {
  const header = Buffer.from("444952430000000300000001", "hex")
  const empty = candidate(add).bytes
  const original = signed(
    header,
    empty.subarray(12, 72),
    Buffer.from("400220006162", "hex"),
    Buffer.alloc(6),
  )
  const before = Buffer.from(original)
  const desired = { mode: "100755", bytes: Buffer.from("본문") }
  const result = candidate({ ...add, original, desired })
  expect(original).toEqual(before)
  expect(result.bytes).toEqual(candidate({ ...add, desired }).bytes)
  expect(result.bytes.readUInt32BE(4)).toBe(2)
  expect(result.bytes.readUInt32BE(36)).toBe(0o100755)
  expect(result.bytes.buffer).not.toBe(original.buffer)
  result.bytes.fill(0)
  expect(original).toEqual(before)
  expect(() => candidate({ ...add, original, desired: null })).toThrow(DesktopError)
})

test("R09-AC1 제거는 지정한 파일만 삭제하며, 대상이 없으면 중단한다", () => {
  const original = candidate(add).bytes
  const both = candidate({ ...add, original, path: "a" })
  const removed = candidate({ ...add, original: both.bytes, path: "a", desired: null })
  expect(removed).toEqual({ bytes: original, oid: null })
  expect(() => candidate({ ...add, original, path: "a", desired: null })).toThrow(DesktopError)
  expect(() => candidate({ ...add, desired: null })).toThrow(DesktopError)
})

function cached(index: Buffer, tree: Buffer) {
  const header = Buffer.from("TREE\0\0\0\0")
  header.writeUInt32BE(tree.length, 4)
  return signed(index.subarray(0, -20), header, tree)
}

test("R09-AC1 대상 조상의 TREE만 무효화하고 이웃 노드 바이트와 개수를 유지한다", () => {
  const empty = Buffer.from("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "hex")
  const leaf = createHash("sha1")
    .update("tree 29\0" + "100644 f\0")
    .update(empty)
    .digest()
  const root = createHash("sha1")
    .update("tree 56\0" + "40000 a\0")
    .update(leaf)
    .update("40000 b\0")
    .update(leaf)
    .digest()
  const first = candidate({ ...add, path: "a/f" })
  const both = candidate({ ...add, path: "b/f", original: first.bytes })
  const sibling = Buffer.concat([Buffer.from("b\x001 0\n"), leaf])
  const tree = Buffer.concat([
    Buffer.from("\x002 2\n"),
    root,
    Buffer.from("a\x001 0\n"),
    leaf,
    sibling,
  ])
  const request = {
    ...add,
    path: "a/f",
    desired: { mode: "100755", bytes: Buffer.from("different") },
  }
  const changed = candidate({ ...request, original: cached(both.bytes, tree) })
  const plain = candidate({ ...request, original: both.bytes })
  expect(changed.bytes).toEqual(
    cached(plain.bytes, Buffer.concat([Buffer.from("\0-1 2\na\0-1 0\n"), sibling])),
  )
  // 루트가 이미 무효여도 이번 변경으로 사라질 b/의 원래 OID를 먼저 검증한다.
  const corrupt = changed.bytes.subarray(0, -20)
  const last = corrupt.length - 1
  corrupt[last] = (corrupt[last] ?? 0) ^ 1
  expect(() => candidate({ ...request, path: "b/f", original: signed(corrupt) })).toThrow(
    DesktopError,
  )
  tree[10] = (tree[10] ?? 0) ^ 1
  expect(() => candidate({ ...request, original: cached(both.bytes, tree) })).toThrow(DesktopError)
})

test("R09-AC1 취소한 요청은 사본을 만들기 전에, 처리 도중 취소는 반환 전에 거부한다", () => {
  const controller = new AbortController()
  const request = {
    ...add,
    signal: controller.signal,
    desired: {
      ...add.desired,
      get bytes() {
        controller.abort()
        return Buffer.from("취소")
      },
    },
  }
  expect(() => candidate(request)).toThrow(DesktopError)
  expect(() => candidate({ ...add, signal: controller.signal })).toThrow(DesktopError)
})

test("R09-AC1 NTFS·대소문자 별칭과 파일·디렉터리 충돌은 빈 TREE 노드에서도 거절한다", () => {
  const original = candidate({ ...add, path: "folder/file" }).bytes
  for (const path of [
    "Folder/other",
    "folder",
    "folder/file/x",
    "folder/FILE",
    "GIT~1/config",
    ".git./HEAD",
    ".g\u200cit/config",
    "f:stream",
    "COM¹.txt",
    "\uD800",
    "x/../y",
    "x\0y",
    "a.".repeat(129),
  ]) {
    expect(() => candidate({ ...add, original, path }), path).toThrow(DesktopError)
  }
  const stale = cached(original, Buffer.from("\0-1 1\nempty\0-1 0\n"))
  expect(() => candidate({ ...add, original: stale, path: "empty" })).toThrow(DesktopError)
})

test("R09-AC1 잘못된 형식·모드·원문·취소 옵션을 기본값으로 추정하지 않는다", () => {
  const original = candidate(add).bytes
  for (const options of [
    { format: "sha512" },
    { format: "sha256", original },
    { original: null },
    { original, desired: undefined },
    { desired: { ...add.desired, mode: "120000" } },
    { desired: { ...add.desired, bytes: Buffer.from([0]) } },
    { desired: { ...add.desired, bytes: Buffer.alloc(1024 * 1024 + 1, 65) } },
    { desired: { ...add.desired, bytes: new Uint8Array(1) } },
    { signal: null },
    { signal: { aborted: false } },
  ]) {
    const invalid = { ...add, ...options } as Parameters<typeof candidate>[0]
    expect(() => candidate(invalid)).toThrow(DesktopError)
  }
})

test("R09-AC1 생성 중 교체한 원본은 대상 stat만 바꾸고 체크섬을 다시 써도 거절한다", () => {
  const original = candidate(add).bytes
  const desired = {
    mode: "100755",
    get bytes() {
      original.writeUInt32BE(7, 12)
      signed(original.subarray(0, -20)).copy(original)
      return Buffer.from("new")
    },
  }
  expect(() => candidate({ ...add, original, desired })).toThrow(DesktopError)
  const shared = Buffer.from(new SharedArrayBuffer(original.length))
  original.copy(shared)
  expect(() => candidate({ ...add, original: shared })).toThrow(DesktopError)
  expect(() =>
    candidate({ ...add, desired: { ...add.desired, bytes: shared.subarray(0, 0) } }),
  ).toThrow(DesktopError)
})

test("R09-AC1 대상의 특수 표시·충돌 단계와 비표준 원본을 정규화하지 않고 거부한다", () => {
  const clean = candidate(add).bytes.subarray(0, -20)
  const change = { ...add, desired: { mode: "100755", bytes: Buffer.from("staged") } }
  for (const [offset, value] of [
    [72, 0x80],
    [72, 0x10],
    [73, 1],
    [7, 3],
    [7, 4],
    [83, 1],
  ] as const) {
    const body = Buffer.from(clean)
    body[offset] = value
    expect(() => candidate({ ...change, original: signed(body) })).toThrow(DesktopError)
  }
  const header = Buffer.from("444952430000000300000001", "hex")
  const skip = signed(
    header,
    clean.subarray(12, 72),
    Buffer.from("400240006162", "hex"),
    Buffer.alloc(6),
  )
  expect(() => candidate({ ...change, original: skip })).toThrow(DesktopError)
  const optional = signed(clean, Buffer.from("UNTR\0\0\0\0"))
  expect(() => candidate({ ...change, original: optional })).toThrow(DesktopError)
  const keep = candidate({ ...change, path: "b", original: skip })
  expect(keep.bytes.readUInt32BE(4)).toBe(3)
  expect(keep.bytes.subarray(12, 84)).toEqual(skip.subarray(12, -20))
})
