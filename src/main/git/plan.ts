import { hash } from "node:crypto"
import { inflateSync } from "node:zlib"
import { DesktopError } from "../ipc"
import { read, stamp } from "../protection/git-index"
import { candidate } from "./candidate"
import type { CapturedIndex } from "./capture"
import type { Version } from "./comparison"

function objectState(target: CapturedIndex["target"], oid: string, bytes: Buffer) {
  if (!target || target.oid !== oid) throw new DesktopError("conflict")
  const { stat, path, fanIdentity, packs } = target
  if (!stat) return { kind: "new" as const, fanIdentity, packs }
  if (stat.size > 1024 * 1024 + 65536) throw new DesktopError("unsupported")
  const compressed = read(path, stat)
  const header = Buffer.from(`blob ${bytes.length}\0`)
  let raw: Buffer
  try {
    raw = inflateSync(compressed, {
      maxOutputLength: header.length + bytes.length,
      rejectGarbageAfterEnd: true,
    })
  } catch {
    throw new DesktopError("unsupported")
  }
  if (!raw.subarray(0, header.length).equals(header) || !raw.subarray(header.length).equals(bytes))
    throw new DesktopError("conflict")
  return {
    kind: "loose" as const,
    fanIdentity,
    stamp: stamp(stat),
    sha256: hash("sha256", compressed),
  }
}

export function planIndex(snapshot: CapturedIndex, path: string, desired: Version) {
  const { original, format, rootIdentity, location, entries } = snapshot
  const entry = entries.get(path)
  if (!original || !entry || entry.changes.blocked) throw new DesktopError("unsupported")
  const { bytes, stat } = original
  const volume = `${stat.dev}:`
  for (const id of [
    rootIdentity,
    location.adminIdentity,
    location.commonIdentity,
    location.database,
  ])
    if (!id.startsWith(volume)) throw new DesktopError("unsupported")
  const next = candidate({ original: bytes, format, path, desired })
  const previous = entry.flags
  if (!previous?.intent && previous?.mode === desired?.mode && previous?.oid === next.oid)
    throw new DesktopError("invalid")
  const object = next.oid && desired ? objectState(snapshot.target, next.oid, desired.bytes) : null
  const { work, workStat } = entry
  if (!!work !== !!workStat) throw new DesktopError("conflict")
  return {
    work:
      work && workStat
        ? {
            identity: `${workStat.dev}:${workStat.ino}`,
            sha256: hash("sha256", work.bytes),
          }
        : null,
    rootIdentity,
    adminIdentity: location.adminIdentity,
    originalIdentity: `${stat.dev}:${stat.ino}`,
    originalSha256: hash("sha256", bytes),
    mtime: String(stat.mtimeNs / 100n + 116444736000000000n),
    format,
    candidate: next.bytes,
    candidateSha256: hash("sha256", next.bytes),
    oid: next.oid,
    object,
  }
}
