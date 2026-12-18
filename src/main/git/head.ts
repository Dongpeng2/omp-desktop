import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { DesktopError } from "../ipc"

type Format = "sha1" | "sha256"

function requireValid(valid: boolean): asserts valid {
  if (!valid) throw new DesktopError("unsupported")
}

function objectId(oid: string, format: Format) {
  requireValid(
    oid.length === (format === "sha1" ? 40 : 64) && /^[0-9a-f]+$/.test(oid) && !/^0+$/.test(oid),
  )
  return oid
}

function validateRef(ref: string) {
  requireValid(ref.startsWith("refs/") && Buffer.byteLength(ref) <= 4090 && ref === ref.normalize())
  requireValid(!/[\s\p{Cc}\p{Cf}\p{Cs}~^:?*[\\<>"|]|\.\.|@\{/u.test(ref))
  for (const part of ref.split("/")) {
    requireValid(part.length > 0 && part.length <= 255 && !/^\.|\.$|\.lock$/i.test(part))
    requireValid(!/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/i.test(part))
  }
}

export function branchRef(ref: string) {
  requireValid(ref.startsWith("refs/heads/") && !/^refs\/heads\/(?:-|HEAD$|@$)/i.test(ref))
  validateRef(ref)
  return ref
}

export function headRef(bytes: Buffer, format: Format): { ref: string } | { oid: string } {
  requireValid(bytes.length <= 4096 && bytes.at(-1) === 10 && isUtf8(bytes))
  const line = bytes.toString("utf8", 0, bytes.length - 1)
  if (line.startsWith("ref: ")) return { ref: branchRef(line.slice(5)) }
  return { oid: objectId(line, format) }
}

export function scanPacked(
  bytes: Buffer,
  format: Format,
  visit: (name: string, oid: string, folded: string) => void,
) {
  requireValid(bytes.length <= 4 * 1024 * 1024 && bytes.at(-1) === 10 && isUtf8(bytes))
  const seen = new Set<string>()
  let sorted = false
  let previous: Buffer | undefined
  let canPeel = false
  for (let start = 0; start < bytes.length; ) {
    const end = bytes.indexOf(10, start)
    requireValid(end - start <= 4155)
    const line = bytes.toString("utf8", start, end)
    if (start === 0 && line.startsWith("#")) {
      requireValid(/^# pack-refs with:(?: peeled)?(?: fully-peeled)?(?: sorted)? ?$/.test(line))
      sorted = line.includes(" sorted")
    } else if (line.startsWith("^")) {
      requireValid(canPeel)
      objectId(line.slice(1), format)
      canPeel = false
    } else {
      const space = line.indexOf(" ")
      requireValid(space > 0)
      const oid = objectId(line.slice(0, space), format)
      const name = line.slice(space + 1)
      validateRef(name)
      if (sorted) {
        const key = bytes.subarray(start + space + 1, end)
        requireValid(!previous || previous.compare(key) < 0)
        previous = key
      }
      const folded = name.toUpperCase()
      requireValid(!seen.has(folded))
      seen.add(folded)
      visit(name, oid, folded)
      canPeel = name.startsWith("refs/tags/")
    }
    start = end + 1
  }
}

function packedTip(ref: string, bytes: Buffer, format: Format) {
  const target = ref.toUpperCase()
  let found: string | undefined
  scanPacked(bytes, format, (name, oid, folded) => {
    if (name === ref) found = oid
    else
      requireValid(
        folded !== target && !folded.startsWith(`${target}/`) && !target.startsWith(`${folded}/`),
      )
  })
  return found
}

export function tip(
  ref: string,
  loose: Buffer | undefined,
  packed: Buffer | undefined,
  format: Format,
): string | undefined {
  branchRef(ref)
  const fallback = packed === undefined ? undefined : packedTip(ref, packed, format)
  if (loose === undefined) return fallback
  requireValid(loose.length <= 65 && loose.at(-1) === 10)
  return objectId(loose.toString("latin1", 0, loose.length - 1), format)
}

export function commitTree(bytes: Buffer, oid: string): string {
  requireValid(bytes.length <= 1024 * 1024)
  const format = oid.length === 40 ? "sha1" : "sha256"
  objectId(oid, format)
  const hash = createHash(format).update(`commit ${bytes.length}\0`).update(bytes).digest("hex")
  if (hash !== oid) throw new DesktopError("conflict")
  const end = 5 + oid.length
  requireValid(bytes.toString("latin1", 0, 5) === "tree " && bytes[end] === 10)
  const separator = bytes.indexOf("\n\n", end)
  requireValid(separator >= end)
  const headers = bytes.subarray(end, separator)
  requireValid(!headers.includes(0) && !headers.includes("\ntree "))
  return objectId(bytes.toString("latin1", 5, end), format)
}
