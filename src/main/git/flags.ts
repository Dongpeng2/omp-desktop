import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { DesktopError } from "../ipc"

export type IndexFlag = {
  relativePath: string
  mode: string
  oid: string
  stage: number
  intent: boolean
  skip: boolean
  assume: boolean
}

function requireIndex(valid: boolean): asserts valid {
  if (!valid) throw new DesktopError("unsupported")
}

function indexPath(name: Buffer) {
  requireIndex(name.length < 32768 && isUtf8(name))
  const path = name.toString("utf8")
  requireIndex(!/[\\:\p{Cc}]|(?:^|\/)(?:\.{1,2}|\.git)?(?:\/|$)/iu.test(path))
  return path
}

// The sole supported extension is a cache, never a source of entry metadata.
function checkTree(cache: Buffer, width: number, count: number) {
  requireIndex(cache.length >= 8 && cache.toString("latin1", 0, 4) === "TREE")
  requireIndex(cache.readUInt32BE(4) === cache.length - 8)
  let offset = 8
  function node(depth: number) {
    requireIndex(depth <= 256)
    const nul = cache.indexOf(0, offset)
    requireIndex(depth === 0 ? nul === offset : nul > offset)
    if (depth) requireIndex(!indexPath(cache.subarray(offset, nul)).includes("/"))
    const lf = cache.indexOf(10, nul + 1)
    requireIndex(lf > nul && lf - nul <= 16)
    const fields = /^(-1|0|[1-9]\d*) (0|[1-9]\d*)$/.exec(cache.toString("latin1", nul + 1, lf))
    requireIndex(fields !== null)
    const entries = Number(fields[1])
    const children = Number(fields[2])
    offset = lf + 1
    if (entries >= 0) {
      requireIndex((depth ? entries <= count : entries === count) && offset + width <= cache.length)
      requireIndex(cache.subarray(offset, offset + width).some((byte) => byte !== 0))
      offset += width
    }
    for (let i = 0; i < children; i++) node(depth + 1)
  }
  node(0)
  requireIndex(offset === cache.length)
}

export function decodeIndex(
  bytes: Buffer,
  format: "sha1" | "sha256",
  purpose?: "capture",
): IndexFlag[] {
  const width = format === "sha1" ? 20 : 32
  requireIndex(bytes.length >= 12 + width && bytes.length < 16 * 1024 * 1024)
  const body = bytes.subarray(0, -width)
  requireIndex(createHash(format).update(body).digest().equals(bytes.subarray(-width)))
  const version = body.readUInt32BE(4)
  requireIndex(body.toString("latin1", 0, 4) === "DIRC" && (version === 2 || version === 3))
  const count = body.readUInt32BE(8)
  requireIndex(count * (43 + width) <= body.length - 12)
  let emptyBlob: string | undefined
  const entries: IndexFlag[] = []
  let previousName: Buffer | undefined
  let previousStage = 0
  let offset = 12
  for (let i = 0; i < count; i++) {
    const start = offset
    requireIndex(start + 42 + width <= body.length)
    const mode = body.readUInt32BE(start + 24).toString(8)
    requireIndex(
      mode === "100644" ||
        mode === "100755" ||
        (purpose === "capture" && (mode === "120000" || mode === "160000")),
    )
    const oid = body.toString("hex", start + 40, start + 40 + width)
    requireIndex(!/^0+$/.test(oid))
    const flags = body.readUInt16BE(start + 40 + width)
    const stage = (flags >> 12) & 3
    offset = start + 42 + width
    let extended = 0
    if (flags & 0x4000) {
      requireIndex(version === 3 && offset + 2 <= body.length)
      extended = body.readUInt16BE(offset)
      requireIndex(extended !== 0 && !(extended & ~0x6000) && stage === 0)
      offset += 2
    }
    const intent = !!(extended & 0x2000)
    if (intent) {
      emptyBlob ??= createHash(format).update("blob 0\0").digest("hex")
      requireIndex(oid === emptyBlob)
    }
    const end = body.indexOf(0, offset)
    requireIndex(end > offset && Math.min(end - offset, 0xfff) === (flags & 0xfff))
    const name = body.subarray(offset, end)
    const relativePath = indexPath(name)
    if (previousName) {
      const order = previousName.compare(name)
      requireIndex(order < 0 || (order === 0 && previousStage > 0 && previousStage < stage))
    }
    previousName = name
    previousStage = stage
    // Padding is relative to this entry, including its terminating NUL.
    offset = end + 8 - ((end - start) % 8)
    requireIndex(offset <= body.length)
    for (let j = end + 1; j < offset; j++) requireIndex(body[j] === 0)
    entries.push({
      relativePath,
      mode,
      oid,
      stage,
      intent,
      skip: !!(extended & 0x4000),
      assume: !!(flags & 0x8000),
    })
  }
  if (offset < body.length) checkTree(body.subarray(offset), width, count)
  return entries
}
