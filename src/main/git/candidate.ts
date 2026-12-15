import { createHash } from "node:crypto"
import { DesktopError } from "../ipc"
import { verifyCandidate } from "../protection/git-index"
import { validateName } from "../protection/objects"
import { decodeRawIndex, type RawIndex } from "./flags"
import { parseChanges } from "./selection"

type Request = {
  format: "sha1" | "sha256"
  original: Buffer | undefined
  path: string
  desired: { mode: string; bytes: Buffer } | null
  signal?: AbortSignal
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new DesktopError("unsupported")
}

function blob({ mode, bytes }: NonNullable<Request["desired"]>, format: Request["format"]) {
  check(mode === "100644" || mode === "100755")
  check(Buffer.isBuffer(bytes) && bytes.buffer instanceof ArrayBuffer)
  parseChanges(bytes, bytes, Buffer.alloc(0))
  return {
    mode,
    oid: createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
  }
}

// 검증한 사본에서 조상 노드의 개수와 OID만 줄인다. 나머지는 재인코딩하지 않는다.
function invalidateTree(
  copy: Buffer,
  offset: number,
  tree: RawIndex["tree"],
  width: number,
  path: string,
) {
  let start = offset + 8
  let written = start
  let cursor = start
  for (const node of tree) {
    const count = copy.indexOf(0, cursor) + 1
    const end = copy.indexOf(10, count) + 1
    cursor = end + (node.entries < 0 ? 0 : width)
    if (node.entries < 0 || !path.startsWith(node.prefix)) continue
    written += copy.copy(copy, written, start, count)
    written += copy.write(`-1 ${node.children}\n`, written)
    start = cursor
  }
  written += copy.copy(copy, written, start, cursor)
  copy.writeUInt32BE(written - offset - 8, offset + 4)
  return written
}

function generate({ format, original, path, desired }: Request) {
  check(format === "sha1" || format === "sha256")
  check(typeof path === "string" && path.length < 32768 && Buffer.byteLength(path) < 32768)
  check(!/\p{Default_Ignorable_Code_Point}/u.test(path))
  for (const part of path.split("/")) {
    validateName(part)
    check(!/~\d+(?:\.|$)/.test(part))
  }
  check(
    original === undefined ||
      (Buffer.isBuffer(original) &&
        original.buffer instanceof ArrayBuffer &&
        original.length < 16 * 1024 * 1024),
  )
  const digest = original && createHash("sha256").update(original).digest()
  const copy = original && Buffer.from(original)
  const { entries, raw, tree } = copy
    ? decodeRawIndex(copy, format)
    : { entries: [], raw: [], tree: [] }
  const target = desired === null ? null : blob(desired, format)
  const width = format === "sha1" ? 20 : 32
  const name = Buffer.from(path)
  const size = target ? (42 + width + name.length + 8) & ~7 : 0
  let at = 12
  let end = 12
  let replaced = 0
  let version = 2
  // Git은 UTF-16 문자열이 아니라 패딩 전의 UTF-8 이름 바이트 순서로 정렬한다.
  for (const record of raw) {
    const extended = record.readUInt16BE(40 + width) & 0x4000
    const start = 42 + width + (extended ? 2 : 0)
    const order = record.compare(name, 0, name.length, start, record.indexOf(0, start))
    if (order < 0) at += record.length
    if (order === 0) replaced = record.length
    else if (extended) version = 3
    end += record.length
  }
  check(target || replaced)
  const count = entries.length + (target ? 1 : 0) - (replaced ? 1 : 0)
  if (copy && tree.length) end = invalidateTree(copy, end, tree, width, path)
  const length = end - replaced + size + width
  check(count <= 10_000 && length < 16 * 1024 * 1024)
  const bytes = Buffer.alloc(length)
  bytes.write("DIRC")
  bytes.writeUInt32BE(version, 4)
  bytes.writeUInt32BE(count, 8)
  copy?.copy(bytes, 12, 12, at)
  if (target) {
    bytes.writeUInt32BE(Number.parseInt(target.mode, 8), at + 24)
    bytes.write(target.oid, at + 40, "hex")
    bytes.writeUInt16BE(Math.min(name.length, 0xfff), at + 40 + width)
    name.copy(bytes, at + 42 + width)
  }
  copy?.copy(bytes, at + size, at + replaced, end)
  createHash(format)
    .update(bytes.subarray(0, -width))
    .digest()
    .copy(bytes, bytes.length - width)
  verifyCandidate(original, bytes, format, path, target)
  if (original) check(digest && createHash("sha256").update(original).digest().equals(digest))
  return { bytes, oid: target?.oid ?? null }
}

export function candidate(request: Request) {
  try {
    const { signal } = request
    check(signal === undefined || (signal instanceof AbortSignal && !signal.aborted))
    const result = generate(request)
    check(!signal?.aborted)
    return result
  } catch {
    throw new DesktopError("unsupported")
  }
}
