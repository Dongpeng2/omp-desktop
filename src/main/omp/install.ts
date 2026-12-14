import { createHash, randomUUID } from "node:crypto"
import {
  type BigIntStats,
  constants,
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs"
import { copyFile, type FileHandle, lstat, open, readdir } from "node:fs/promises"
import { delimiter, dirname, join, normalize, sep } from "node:path"
import { z } from "zod"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { signedVersion } from "./signature"

export type Executable = {
  path: string
  version: string
  identity: string
  sha256: string
  source: "managed" | "existing"
}

export type Release = { version: string; notes: string; sha256: string; size: number }

const versionPattern = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/

function local(path: string) {
  return /^[a-z]:[\\/]/i.test(path) && !/[\p{Cc}<>:"|?*]/u.test(path.slice(2))
}

export function managedPath(userData: string, version: string) {
  if (!versionPattern.test(version)) throw new DesktopError("invalid")
  return join(userData, "omp", version, "omp.exe")
}

export async function discover(userData: string): Promise<string[]> {
  const candidates = new Map<string, string>()
  const add = (path: string) => candidates.set(path.toLowerCase(), path)
  const standard = process.env.LOCALAPPDATA
  if (standard && local(standard)) add(join(standard, "omp", "omp.exe"))
  for (const entry of process.env.PATH?.split(delimiter) ?? []) {
    const dir = entry.replace(/^"(.*)"$/, "$1")
    if (local(dir)) {
      for (const name of ["omp.exe", "omp.cmd", "omp.bat", "omp.ps1"]) add(join(dir, name))
    }
  }
  const versions = await readdir(join(userData, "omp"), { withFileTypes: true }).catch(() => [])
  for (const dir of versions) {
    if (dir.isDirectory() && versionPattern.test(dir.name)) add(managedPath(userData, dir.name))
  }
  const paths = [...candidates.values()]
  const files = await Promise.all(
    paths.map((path) =>
      lstat(path).then(
        (s) => s.isFile(),
        () => false,
      ),
    ),
  )
  return paths.filter((_, i) => files[i])
}

function inspect(path: string) {
  if (!local(path) || !/\.exe$/i.test(path)) throw new DesktopError("unsupported")
  let real: string
  let stat: BigIntStats
  try {
    real = realpathSync.native(path)
    stat = lstatSync(path, { bigint: true })
  } catch {
    throw new DesktopError("io")
  }
  if (
    real.toLowerCase() !== normalize(path).toLowerCase() ||
    !stat.isFile() ||
    !stat.ino ||
    stat.nlink !== 1n
  )
    throw new DesktopError("denied")
  const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  return { path: real, identity }
}

export function assertUnchanged(exe: Executable): void {
  if (inspect(exe.path).identity !== exe.identity) throw new DesktopError("stale")
}

async function hashFile(path: string, expected?: number) {
  const hash = createHash("sha256")
  let bytes = 0
  const limit = expected ?? 1024 ** 3
  for await (const chunk of createReadStream(path, { end: limit, highWaterMark: 1024 * 1024 })) {
    bytes += chunk.length
    hash.update(chunk)
  }
  if (bytes > limit || (expected !== undefined && bytes !== expected))
    throw new DesktopError("conflict")
  return hash.digest("hex")
}

export async function identify(userData: string, path: string): Promise<Executable> {
  const file = inspect(path)
  const sha256 = await hashFile(file.path)
  const version = await signedVersion(file.path)
  if (!versionPattern.test(version)) throw new DesktopError("unsupported")
  const key = file.path.toLowerCase()
  const managed = key.startsWith(join(userData, "omp").toLowerCase() + sep)
  if (managed && key !== managedPath(userData, version).toLowerCase()) {
    throw new DesktopError("conflict")
  }
  const exe: Executable = { ...file, sha256, version, source: managed ? "managed" : "existing" }
  return recheck(userData, exe, 0)
}

export async function recheck(
  userData: string,
  candidate: Executable,
  age: number,
): Promise<Executable> {
  assertUnchanged(candidate)
  if (age < 0 || age >= 60_000) {
    const fresh = await identify(userData, candidate.path)
    if (fresh.identity !== candidate.identity || fresh.sha256 !== candidate.sha256)
      throw new DesktopError("stale")
    return fresh
  }
  if ((await hashFile(candidate.path)) !== candidate.sha256) throw new DesktopError("stale")
  assertUnchanged(candidate)
  return candidate
}

const repository = "can1357/oh-my-pi"
const assetName = "omp-windows-x64.exe"
const size = z
  .int()
  .positive()
  .max(1024 ** 3)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const metadata = z.object({
  tag_name: z.string().startsWith("v"),
  draft: z.literal(false),
  prerelease: z.literal(false),
  body: z.string().nullish(),
  assets: z.array(z.looseObject({ name: z.string() })),
})
const asset = z.object({
  state: z.literal("uploaded"),
  size,
  digest: z.string().startsWith("sha256:"),
  browser_download_url: z.string(),
})

function downloadUrl(version: string) {
  return `https://github.com/${repository}/releases/download/v${version}/${assetName}`
}

function failure(error: unknown): never {
  if (error instanceof DesktopError) throw error
  throw new DesktopError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "io")
}

export async function latest(): Promise<Release> {
  const data = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  })
    .then((response) => {
      if (!response.ok) throw new DesktopError("io")
      return response.json()
    })
    .catch(failure)
  const info = metadata.safeParse(data)
  if (!info.success) throw new DesktopError("unsupported")
  const version = info.data.tag_name.slice(1)
  const target = asset.safeParse(info.data.assets.find((entry) => entry.name === assetName))
  if (
    !versionPattern.test(version) ||
    !target.success ||
    target.data.browser_download_url !== downloadUrl(version)
  )
    throw new DesktopError("unsupported")
  const sha256 = target.data.digest.slice("sha256:".length)
  if (!digest.safeParse(sha256).success) throw new DesktopError("unsupported")
  return { version, notes: info.data.body?.slice(0, 65_536) ?? "", sha256, size: target.data.size }
}

async function download(file: FileHandle, release: Release) {
  const signal = AbortSignal.timeout(10 * 60_000)
  let response = await fetch(downloadUrl(release.version), { redirect: "manual", signal })
  if (response.status === 302) {
    await response.body?.cancel()
    const url = new URL(response.headers.get("location") ?? "")
    if (
      url.origin !== "https://release-assets.githubusercontent.com" ||
      url.username ||
      url.password
    ) {
      throw new DesktopError("denied")
    }
    response = await fetch(url, { redirect: "error", signal })
  }
  if (response.status !== 200 || !response.body) throw new DesktopError("io")
  const stream = response.body.getReader()
  try {
    let remaining = release.size
    while (true) {
      const { done, value } = await stream.read()
      if (done) break
      remaining -= value.byteLength
      if (remaining < 0) throw new DesktopError("conflict")
      await file.writeFile(value)
    }
    if (remaining !== 0) throw new DesktopError("conflict")
    await file.sync()
  } finally {
    await stream.cancel()
  }
}

async function verify(path: string, release: Release): Promise<Executable> {
  const exe: Executable = {
    ...inspect(path),
    source: "managed",
    version: release.version,
    sha256: release.sha256,
  }
  if (
    (await hashFile(path, release.size)) !== release.sha256 ||
    (await signedVersion(path)) !== release.version
  )
    throw new DesktopError("conflict")
  assertUnchanged(exe)
  return exe
}

export async function install(userData: string, release: Release): Promise<Executable> {
  const path = managedPath(userData, release.version)
  if (!size.safeParse(release.size).success || !digest.safeParse(release.sha256).success) {
    throw new DesktopError("invalid")
  }
  try {
    const root = join(userData, "omp")
    if (!local(root)) throw new DesktopError("denied")
    if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root)
    const parent = inspectRoot(root)
    if (parent.rootKey !== root.toLowerCase()) throw new DesktopError("denied")
    if (lstatSync(dirname(path), { throwIfNoEntry: false })) return await verify(path, release)

    const staging = mkdtempSync(join(root, ".install-"))
    const folder = inspectRoot(staging)
    const temp = join(staging, "omp.exe")
    const file = await open(temp, "wx")
    let owned: BigIntStats | undefined
    try {
      try {
        owned = await file.stat({ bigint: true })
        await download(file, release)
      } finally {
        await file.close()
      }
      const checked = await verify(temp, release)
      if (
        inspectRoot(root).identity !== parent.identity ||
        inspectRoot(staging).identity !== folder.identity
      ) {
        throw new DesktopError("stale")
      }
      renameSync(staging, dirname(path))
      const installed = { ...checked, path }
      assertUnchanged(installed)
      return installed
    } catch (error) {
      // 교체된 디렉터리나 같은 이름의 외부 파일은 실패 정리 대상이 아니다.
      const current = lstatSync(temp, { bigint: true, throwIfNoEntry: false })
      if (
        owned &&
        current?.ino === owned.ino &&
        current.dev === owned.dev &&
        inspectRoot(staging).identity === folder.identity
      ) {
        rmSync(temp)
        rmdirSync(staging)
      }
      throw error
    }
  } catch (error) {
    failure(error)
  }
}

async function copy(source: Executable, path: string) {
  await copyFile(source.path, path, constants.COPYFILE_EXCL)
  const file = { ...source, ...inspect(path) }
  const handle = await open(path, "r+")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
  return file
}

// 같은 디렉터리의 완성된 사본만 원자 교체한다. 잠긴 대상은 지우거나 옮겨 우회하지 않는다.
function swap(target: Executable, next: Executable) {
  assertUnchanged(next)
  assertUnchanged(target)
  try {
    renameSync(next.path, target.path)
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "EPERM" || error.code === "EBUSY")
    ) {
      throw new DesktopError("busy")
    }
    failure(error)
  }
}

export async function replace(
  current: Executable,
  candidate: Executable,
): Promise<() => Promise<void>> {
  if (
    current.source !== "existing" ||
    candidate.source !== "managed" ||
    current.path === candidate.path
  ) {
    throw new DesktopError("denied")
  }
  assertUnchanged(current)
  assertUnchanged(candidate)
  const suffix = randomUUID()
  try {
    const staged = await copy(candidate, `${current.path}.${suffix}.new.exe`)
    let backup: Executable | undefined
    try {
      assertUnchanged(current)
      backup = await copy(current, `${current.path}.${current.version}.${suffix}.bak.exe`)
      assertUnchanged(candidate)
      assertUnchanged(backup)
      swap(current, staged)
    } catch (error) {
      assertUnchanged(staged)
      rmSync(staged.path)
      if (backup) {
        assertUnchanged(current)
        assertUnchanged(backup)
        rmSync(backup.path)
      }
      throw error
    }
    const installed = { ...candidate, ...inspect(current.path), source: current.source }
    return async () => swap(installed, backup)
  } catch (error) {
    failure(error)
  }
}
