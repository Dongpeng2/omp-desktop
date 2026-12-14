import { createPublicKey, verify } from "node:crypto"
import { z } from "zod"
import type { BinaryTarget, Channel } from "../../shared/updates"
import { DesktopError } from "../ipc"

export type Asset = { id: number; size: number; name: string }
export type Candidate = {
  id: number
  version: string
  channel: Channel
  target: BinaryTarget
  notes: string
  binary: Asset
  signature: Asset
}

type Version = { major: number; minor: number; patch: number; beta?: number; version: string }

function parseTag(tag: string): Version | undefined {
  const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(tag)
  if (!match) return
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const beta = match[4] === undefined ? undefined : Number(match[4])
  if (![major, minor, patch, beta ?? 0].every(Number.isSafeInteger)) return
  return { major, minor, patch, beta, version: tag.slice(1) }
}

function newer(a: Version, b: Version) {
  if (a.major !== b.major) return a.major > b.major
  if (a.minor !== b.minor) return a.minor > b.minor
  if (a.patch !== b.patch) return a.patch > b.patch
  return b.beta !== undefined && (a.beta === undefined || a.beta > b.beta)
}

const header = z.object({ draft: z.boolean(), tag_name: z.string().optional() })
const identity = z.object({ prerelease: z.boolean(), id: z.int().positive() })
const signatureLimit = 16 * 1024
const details = z.object({
  body: z.string().max(65_536).nullish(),
  assets: z.array(
    z.object({
      id: z.int().positive(),
      name: z.string(),
      size: z.int().nonnegative(),
      state: z.string(),
    }),
  ),
})

export function candidate(
  rows: readonly unknown[],
  current: string,
  channel: Channel,
  target: BinaryTarget,
): Candidate | undefined {
  const installed = parseTag(current.startsWith("v") ? current : `v${current}`)
  if (!installed) throw new DesktopError("unsupported")
  const ids = new Set<number>()
  const versions = new Set<string>()
  let best: { row: unknown; id: number; tag: Version } | undefined
  for (const row of rows) {
    const info = header.safeParse(row).data
    if (info?.draft) continue
    if (!info?.tag_name) throw new DesktopError("unsupported")
    const tag = parseTag(info.tag_name)
    if (!tag || !newer(tag, installed)) continue
    const data = identity.safeParse(row).data
    if (!data || data.prerelease !== (tag.beta !== undefined)) throw new DesktopError("unsupported")
    if (data.prerelease && channel === "stable") continue
    if (ids.has(data.id) || versions.has(tag.version)) throw new DesktopError("unsupported")
    ids.add(data.id)
    versions.add(tag.version)
    if (!best || newer(tag, best.tag)) best = { row, id: data.id, tag }
  }
  if (!best) return
  const data = details.safeParse(best.row).data
  if (!data) throw new DesktopError("unsupported")
  const { version, beta } = best.tag
  const name = `OMP-Desktop-${version}-${target}-x64.exe`
  const { assets } = data
  function asset(filename: string, limit: number): Asset {
    const found = assets.find((item) => item.name === filename)
    if (
      found?.state !== "uploaded" ||
      !found.size ||
      found.size > limit ||
      assets.some((item) => item !== found && (item.name === filename || item.id === found.id))
    )
      throw new DesktopError("unsupported")
    return { id: found.id, name: filename, size: found.size }
  }
  return {
    id: best.id,
    version,
    channel: beta === undefined ? "stable" : "beta",
    target,
    notes: data.body ?? "",
    binary: asset(name, 1024 ** 3),
    signature: asset(`${name}.sig.json`, signatureLimit),
  }
}

const signedManifest = z.object({ payload: z.string(), signature: z.string() })
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const hashes = z.object({ sha256: digest, inventorySha256: digest })

function json(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString())
  } catch {
    throw new DesktopError("unsupported")
  }
}

// 재직렬화한 바이트와 비교해 중복 키, 순서·인코딩·패딩 변형도 거부한다.
function requireCanonical(bytes: Uint8Array, expected: object) {
  if (!Buffer.from(JSON.stringify(expected)).equals(bytes)) throw new DesktopError("unsupported")
}

function authentic(key: string, payload: Buffer, signature: Buffer) {
  try {
    const pem = key.trim().replaceAll("\r\n", "\n")
    if (!pem.startsWith("-----BEGIN PUBLIC KEY-----\n")) return false
    const publicKey = createPublicKey(pem)
    return (
      publicKey.asymmetricKeyType === "ed25519" &&
      publicKey.export({ format: "pem", type: "spki" }).toString().trim() === pem &&
      verify(null, payload, publicKey, signature)
    )
  } catch {
    return false
  }
}

export function verifiedManifest(
  envelope: Uint8Array,
  key: string,
  release: Candidate,
): { sha256: string; inventorySha256: string } {
  if (envelope.byteLength !== release.signature.size || envelope.byteLength > signatureLimit)
    throw new DesktopError("unsupported")
  const signed = signedManifest.safeParse(json(envelope)).data
  if (!signed) throw new DesktopError("unsupported")
  const payload = Buffer.from(signed.payload, "base64")
  const signature = Buffer.from(signed.signature, "base64")
  requireCanonical(envelope, {
    payload: payload.toString("base64"),
    signature: signature.toString("base64"),
  })
  if (!authentic(key, payload, signature)) throw new DesktopError("unsupported")
  const result = hashes.safeParse(json(payload)).data
  if (!result) throw new DesktopError("unsupported")
  requireCanonical(payload, {
    schemaVersion: 1,
    repositoryId: 1495813601,
    version: release.version,
    channel: release.channel,
    target: release.target,
    platform: "win32-x64",
    name: release.binary.name,
    size: release.binary.size,
    sha256: result.sha256,
    inventorySha256: result.inventorySha256,
  })
  return result
}
