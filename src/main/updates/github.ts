import { createHash } from "node:crypto"
import { type FileHandle, lstat, open } from "node:fs/promises"
import { dirname, normalize } from "node:path"
import { z } from "zod"
import { validToken } from "../../shared/consent"
import { githubLogin } from "../../shared/updates"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"

export const repository = "Dongpeng2/omp-desktop"
export type Auth = { source: "gh" | "token"; token: string }
const repo = `/repos/${repository}`
const account = z.object({ id: z.int().positive(), login: githubLogin })
const project = z.object({
  id: z.literal(1495813601),
  owner: account.extend({ login: z.literal("Dongpeng2") }),
  name: z.literal("omp-desktop"),
  full_name: z.literal(repository),
  private: z.literal(true),
  permissions: z.object({ pull: z.literal(true) }),
})

async function bounded<T>(
  parent: AbortSignal,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(ms)])
  try {
    signal.throwIfAborted()
    const result = await run(signal)
    signal.throwIfAborted()
    return result
  } catch (error) {
    if (parent.aborted) throw new DesktopError("cancelled")
    if (signal.aborted) throw new DesktopError("timeout")
    if (error instanceof DesktopError) throw error
    throw new DesktopError("io")
  }
}

function expiration(headers: Headers) {
  const value = headers.get("github-authentication-token-expiration")
  if (value === null) return
  const iso = value.replace(/ UTC$/, "Z").replace(" ", "T")
  if (!z.iso.datetime().safeParse(iso).success) throw new DesktopError("denied")
  const time = Date.parse(iso)
  if (time <= Date.now()) throw new DesktopError("disconnected")
  return time
}

type Asset = { id: number; size: number }

function checkAsset({ id, size }: Asset, limit: number) {
  if (
    !Number.isSafeInteger(id) ||
    id < 1 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > limit
  )
    throw new DesktopError("invalid")
}

const cdn = /^https:\/\/(?:objects|release-assets)\.githubusercontent\.com(?::443)?\/[^#\\\s]*$/i

async function receive(
  auth: Auth,
  source: string | Asset,
  signal: AbortSignal,
  limit: number,
  consume: (bytes: Uint8Array) => void | Promise<void>,
) {
  signal.throwIfAborted()
  if (auth.source === "token" && !validToken(auth.token)) throw new DesktopError("invalid")
  const asset = typeof source !== "string"
  const path = asset ? `${repo}/releases/assets/${source.id}` : source
  const options: RequestInit = {
    signal,
    redirect: "manual",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    cache: "no-store",
  }
  const headers = {
    "User-Agent": "OMP-Desktop",
    Accept: asset ? "application/octet-stream" : "application/vnd.github+json",
    "Accept-Encoding": "identity",
  }
  let response = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: { ...headers, Authorization: `Bearer ${auth.token}` },
  })
  if (asset && response.status === 302) {
    void response.body?.cancel().catch(() => {})
    const location = response.headers.get("location") ?? ""
    if (!cdn.test(location) || decodeURIComponent(location).includes(auth.token))
      throw new DesktopError("denied")
    signal.throwIfAborted()
    response = await fetch(location, { ...options, headers })
  }
  const reader = response.body?.getReader()
  const cancel = () => {
    void reader?.cancel().catch(() => {})
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    if (response.status === 401) throw new DesktopError("disconnected")
    if (
      response.status === 403 ||
      response.status === 404 ||
      (response.status >= 300 && response.status < 400)
    )
      throw new DesktopError("denied")
    if (response.status !== 200 || !reader) throw new DesktopError("io")
    if (auth.source === "token" && response.headers.has("x-oauth-scopes"))
      throw new DesktopError("denied")
    const expiresAt = expiration(response.headers)
    const length = response.headers.get("content-length")
    if (length !== null && asset && length !== String(limit)) throw new DesktopError("conflict")
    if (Number(length) > limit) throw new DesktopError("unsupported")
    let size = 0
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new DesktopError(asset ? "conflict" : "unsupported")
      await consume(value)
    }
    if (asset && size !== limit) throw new DesktopError("conflict")
    return { headers: response.headers, expiresAt }
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
  }
}

async function metadata(auth: Auth, path: string, signal: AbortSignal, limit = 256 * 1024) {
  const chunks: Uint8Array[] = []
  const info = await receive(auth, path, signal, limit, (bytes) => {
    chunks.push(bytes)
  })
  try {
    const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
    return { data, ...info }
  } catch {
    throw new DesktopError("unsupported")
  }
}

export async function readSignature(
  auth: Auth,
  asset: Asset,
  signal: AbortSignal,
): Promise<Uint8Array> {
  checkAsset(asset, 16 * 1024)
  return bounded(signal, 15_000, async (active) => {
    const bytes = new Uint8Array(asset.size)
    let offset = 0
    await receive(auth, asset, active, asset.size, (chunk) => {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    })
    return bytes
  })
}

export async function identify(
  auth: Auth,
  signal: AbortSignal,
): Promise<{ id: number; login: string; expiresAt?: number }> {
  return bounded(signal, 15_000, async (active) => {
    const profile = await metadata(auth, "/user", active)
    const user = account.safeParse(profile.data)
    if (!user.success) throw new DesktopError("denied")
    const repositoryInfo = await metadata(auth, repo, active)
    const remote = project.safeParse(repositoryInfo.data)
    if (!remote.success) throw new DesktopError("denied")
    const owner = remote.data.owner
    if (auth.source === "token" && (user.data.id !== owner.id || user.data.login !== owner.login))
      throw new DesktopError("denied")
    const expiresAt = profile.expiresAt ?? repositoryInfo.expiresAt
    if (repositoryInfo.expiresAt !== undefined && expiresAt !== repositoryInfo.expiresAt)
      throw new DesktopError("denied")
    return expiresAt === undefined ? user.data : { ...user.data, expiresAt }
  })
}

export async function releaseRows(auth: Auth, signal: AbortSignal): Promise<unknown[]> {
  return bounded(signal, 60_000, async (active) => {
    const rows: unknown[] = []
    for (let page = 1; page <= 10; page++) {
      const path = `${repo}/releases?per_page=100&page=${page}`
      const { data, headers } = await bounded(active, 15_000, (current) =>
        metadata(auth, path, current, 8 * 1024 * 1024),
      )
      if (!Array.isArray(data) || data.length > 100) throw new DesktopError("unsupported")
      rows.push(...data)
      // Link는 다음 쪽 존재 여부만 알린다. 주소는 위에서 직접 구성한다.
      if (data.length < 100 && !/\brel\s*=\s*"?next\b/i.test(headers.get("link") ?? "")) return rows
    }
    throw new DesktopError("unsupported")
  })
}

async function verify(
  file: FileHandle,
  path: string,
  size: number,
  sha256: string,
  signal: AbortSignal,
) {
  const opened = await file.stat({ bigint: true })
  if (!opened.isFile() || !opened.ino || opened.nlink !== 1n || opened.size !== BigInt(size))
    throw new DesktopError("conflict")
  const hash = createHash("sha256")
  const buffer = Buffer.allocUnsafe(Math.min(size, 1024 * 1024))
  let offset = 0
  while (offset < size) {
    signal.throwIfAborted()
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
    if (!bytesRead) throw new DesktopError("conflict")
    hash.update(buffer.subarray(0, bytesRead))
    offset += bytesRead
  }
  if (hash.digest("hex") !== sha256) throw new DesktopError("conflict")
  const current = await lstat(path, { bigint: true })
  if (
    !current.isFile() ||
    current.nlink !== 1n ||
    current.dev !== opened.dev ||
    current.ino !== opened.ino ||
    current.size !== opened.size ||
    current.mtimeNs !== opened.mtimeNs ||
    current.ctimeNs !== opened.ctimeNs
  )
    throw new DesktopError("conflict")
}

export type PreparedFile = { path: string; dev: bigint; ino: bigint }

export async function download(
  auth: Auth,
  asset: Asset,
  sha256: string,
  { path, dev, ino }: PreparedFile,
  signal: AbortSignal,
): Promise<void> {
  checkAsset(asset, 1024 ** 3)
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new DesktopError("invalid")
  const { id, size } = asset
  return bounded(signal, 10 * 60_000, async (active) => {
    const directory = dirname(path)
    const parent = inspectRoot(directory)
    if (parent.displayPath.toLowerCase() !== normalize(directory).toLowerCase())
      throw new DesktopError("denied")
    // The launcher exclusively creates and pins this NTFS object until it is staged or dropped.
    const file = await open(path, "r+")
    try {
      const opened = await file.stat({ bigint: true })
      if (
        !opened.isFile() ||
        !ino ||
        opened.dev !== dev ||
        opened.ino !== ino ||
        opened.nlink !== 1n ||
        opened.size !== 0n
      )
        throw new DesktopError("conflict")
      const hash = createHash("sha256")
      await receive(auth, { id, size }, active, size, (bytes) => {
        hash.update(bytes)
        return file.writeFile(bytes)
      })
      if (hash.digest("hex") !== sha256) throw new DesktopError("conflict")
      await file.sync()
      await verify(file, path, size, sha256, active)
      if (inspectRoot(directory).identity !== parent.identity) throw new DesktopError("conflict")
    } finally {
      await file.close()
    }
  })
}
