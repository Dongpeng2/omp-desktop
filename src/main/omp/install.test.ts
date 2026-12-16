import { type ChildProcess, spawn } from "node:child_process"
import { channel } from "node:diagnostics_channel"
import { once } from "node:events"
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, relative } from "node:path"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { objectHelper } from "../protection/object-helper.fixture"
import * as omp from "./install"
import * as windows from "./signature"

function sandbox() {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-runtime-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function file(dir: string, name = "omp.exe", content = "unverified") {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test("R02-AC1 절대 PATH·기본 위치·관리형을 구분할 후보만 중복 없이 찾는다", async () => {
  const dir = sandbox()
  const bin = join(dir, "별도 경로")
  const local = join(dir, "local")
  const project = join(dir, "project")
  const installed = file(bin)
  const wrapper = file(bin, "omp.cmd", "exit 1")
  const standard = file(join(local, "omp"))
  const managed = file(join(dir, "omp", "19.6.0"))
  file(project)
  file(join(dir, "omp", "incomplete"))
  vi.stubEnv("LOCALAPPDATA", local)
  const relativeProject = relative(process.cwd(), project).replace(/^[A-Z]:/i, "")
  vi.stubEnv("PATH", [relativeProject, bin, `"${bin}"`, ""].join(delimiter))
  expect((await omp.discover(dir)).sort()).toEqual([installed, wrapper, standard, managed].sort())
})

for (const [kind, name, contents, refusal] of [
  ["서명이 없는", "omp.exe", null, 23],
  ["형식이 손상된", "omp.exe", "unverified", 24],
  ["스크립트인", "omp.cmd", "exit 1", null],
] as const) {
  test(`R02-AC1 ${kind} 설치본은 경로를 노출하지 않고 거부한다`, async () => {
    using folder = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "desktop-runtime-"))
    const dir = folder.path
    const path = join(dir, name)
    if (contents === null) copyFileSync(objectHelper.path, path)
    else writeFileSync(path, contents)
    const signature = vi.spyOn(windows, "signedVersion")
    const children: ChildProcess[] = []
    const launches = channel("tracing:child_process.spawn:start")
    function observe(event: unknown) {
      const { process: child, options } = event as {
        process: ChildProcess
        options: { envPairs?: string[] }
      }
      if (
        child.spawnfile.endsWith("\\powershell.exe") &&
        options.envPairs?.includes(`DESKTOP_EXE=${path}`)
      )
        children.push(child)
    }
    launches.subscribe(observe)
    try {
      const started = performance.now()
      await expect(omp.identify(dir, path)).rejects.toThrow(/^unsupported$/)
      expect(performance.now() - started).toBeLessThan(30_000)
      const count = refusal === null ? 0 : 1
      expect(signature).toHaveBeenCalledTimes(count)
      expect(children.length).toBe(count)
      if (refusal !== null) {
        expect(children[0]?.exitCode).toBe(refusal)
        expect(children[0]?.signalCode).toBeNull()
      }
    } finally {
      launches.unsubscribe(observe)
    }
  }, 35_000)
}

test("R02-AC1 선택 전 내용과 정체를 재검사하고 기한이 지나면 서명을 다시 확인한다", async () => {
  const dir = sandbox()
  const path = file(dir, "omp.exe", "first")
  const signature = vi.spyOn(windows, "signedVersion").mockResolvedValue("19.6.0")
  const candidate = await omp.identify(dir, path)
  signature.mockRejectedValue(new Error("expired"))
  await expect(omp.recheck(dir, candidate, 1)).resolves.toEqual(candidate)
  await expect(omp.recheck(dir, candidate, 60_001)).rejects.toThrow("expired")
  await expect(omp.recheck(dir, { ...candidate, sha256: "0".repeat(64) }, 1)).rejects.toThrow(
    "stale",
  )
  writeFileSync(path, "other")
  await expect(omp.recheck(dir, candidate, 1)).rejects.toThrow("stale")
  renameSync(path, join(dir, "changed"))
  file(dir, "omp.exe", "first")
  await expect(omp.recheck(dir, candidate, 1)).rejects.toThrow("stale")
  linkSync(path, join(dir, "another"))
  await expect(omp.recheck(dir, candidate, 1)).rejects.toThrow("denied")
})

const release = {
  version: "19.6.0",
  notes: "수정 사항",
  // SHA-256("abc")
  sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  size: 3,
}
const asset = {
  name: "omp-windows-x64.exe",
  browser_download_url:
    "https://github.com/can1357/oh-my-pi/releases/download/v19.6.0/omp-windows-x64.exe",
  state: "uploaded",
  digest: `sha256:${release.sha256}`,
  size: release.size,
}

test("R02-AC2 승인 전에는 고정 저장소의 정식 Windows 자산 정보만 조회한다", async () => {
  const metadata = {
    tag_name: "v19.6.0",
    draft: false,
    prerelease: false,
    body: release.notes,
    assets: [asset],
  }
  const fetch = vi.fn(async () => Response.json(metadata))
  vi.stubGlobal("fetch", fetch)
  await expect(omp.latest()).resolves.toEqual(release)
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://api.github.com/repos/can1357/oh-my-pi/releases/latest",
    expect.objectContaining({ redirect: "error" }),
  )
  for (const change of [
    { tag_name: "v../other" },
    { prerelease: true },
    { assets: [{ ...asset, digest: null }] },
    { assets: [{ ...asset, browser_download_url: "https://example.org/omp.exe" }] },
  ]) {
    fetch.mockResolvedValueOnce(Response.json({ ...metadata, ...change }))
    await expect(omp.latest()).rejects.toThrow("unsupported")
  }
})

test("R02-AC2 승인한 해시와 서명이 맞는 버전만 별도 설치하고 기존 선택과 PATH를 보존한다", async () => {
  const dir = sandbox()
  const existing = file(join(dir, "bin"))
  vi.stubEnv("PATH", join(dir, "bin"))
  const fetch = vi.fn().mockResolvedValueOnce(new Response("abc"))
  vi.stubGlobal("fetch", fetch)
  vi.spyOn(windows, "signedVersion").mockResolvedValue(release.version)
  const installed = await omp.install(dir, release)
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    asset.browser_download_url,
    expect.objectContaining({ redirect: "manual" }),
  )
  expect(installed).toMatchObject({
    source: "managed",
    path: join(dir, "omp", release.version, "omp.exe"),
    version: release.version,
  })
  expect(readFileSync(installed.path, "utf8")).toBe("abc")
  expect(readFileSync(existing, "utf8")).toBe("unverified")
  expect(process.env.PATH).toBe(join(dir, "bin"))
  await expect(omp.identify(dir, installed.path)).resolves.toEqual(installed)
  await expect(omp.install(dir, release)).resolves.toEqual(installed)
  expect(fetch).toHaveBeenCalledOnce()
  writeFileSync(installed.path, "user change")
  expect(() => omp.assertUnchanged(installed)).toThrow("stale")
  await expect(omp.install(dir, release)).rejects.toThrow("conflict")
  expect(readFileSync(installed.path, "utf8")).toBe("user change")
})

async function updatePair() {
  const dir = sandbox()
  const bin = join(dir, "bin")
  const old = file(bin, "omp.exe", "old")
  const next = file(join(dir, "omp", release.version), "omp.exe", "new")
  vi.spyOn(windows, "signedVersion").mockImplementation(async (path) =>
    readFileSync(path, "utf8") === "old" ? "19.5.0" : release.version,
  )
  const current = await omp.identify(dir, old)
  const candidate = await omp.identify(dir, next)
  return { current, candidate, bin }
}

test("R02-AC3 기존 설치본만 교체하고 같은 볼륨에 이전본과 별도 관리형을 남긴다", async () => {
  const { current, candidate, bin } = await updatePair()
  const restore = await omp.replace(current, candidate)
  expect(readFileSync(current.path, "utf8")).toBe("new")
  expect(
    readdirSync(bin)
      .map((name) => readFileSync(join(bin, name), "utf8"))
      .sort(),
  ).toEqual(["new", "old"])
  await restore()
  expect(readFileSync(current.path, "utf8")).toBe("old")
  expect(readFileSync(candidate.path, "utf8")).toBe("new")
})

test("R02-AC4 내려받는 동안 정션으로 바뀐 설치 위치의 사용자 파일은 정리하지 않는다", async () => {
  const dir = sandbox()
  const root = join(dir, "omp")
  const other = join(dir, "other")
  const personal = file(other, "omp.exe", "user file")
  vi.stubGlobal("fetch", async () => {
    const [name] = readdirSync(root)
    if (name) {
      const stage = join(root, name)
      renameSync(stage, join(dir, "previous"))
      symlinkSync(other, stage, "junction")
    } else {
      renameSync(root, join(dir, "previous"))
      symlinkSync(other, root, "junction")
    }
    return new Response("abc")
  })
  await expect(omp.install(dir, release)).rejects.toThrow()
  expect(readFileSync(personal, "utf8")).toBe("user file")
})

test("R02-AC4 외부 리디렉션·중단·크기·지문·제품 버전 불일치는 설치하지 않는다", async () => {
  const dir = sandbox()
  const previous = file(join(dir, "omp", "19.5.0"))
  const fetch = vi.fn()
  vi.stubGlobal("fetch", fetch)
  vi.spyOn(windows, "signedVersion").mockResolvedValue("19.5.0")
  for (const response of [
    Response.redirect("https://example.org/omp.exe"),
    new Response("ab"),
    new Response("abcd"),
    new Response("abd"),
    new Response("abc"),
  ]) {
    fetch.mockResolvedValueOnce(response)
    await expect(omp.install(dir, release)).rejects.toThrow(/^(denied|conflict)$/)
    expect(readdirSync(join(dir, "omp"))).toEqual(["19.5.0"])
  }
  expect(fetch).toHaveBeenCalledTimes(5)
  expect(readFileSync(previous, "utf8")).toBe("unverified")
})

test("R02-AC4 교체 전 승인 대상이나 후보가 바뀌면 갱신을 중지한다", async () => {
  for (const target of ["current", "candidate"] as const) {
    const pair = await updatePair()
    const exe = pair[target]
    renameSync(exe.path, `${exe.path}.before`)
    writeFileSync(exe.path, "alt")
    await expect(omp.replace(pair.current, pair.candidate)).rejects.toThrow("stale")
    expect(readFileSync(exe.path, "utf8")).toBe("alt")
    expect(readFileSync(pair.current.path, "utf8")).toBe(target === "current" ? "alt" : "old")
  }
})

test("R02-AC4 연결 실패 시 변경된 외부 파일을 덮지 않고 백업도 유지한다", async () => {
  const { current, candidate, bin } = await updatePair()
  const restore = await omp.replace(current, candidate)
  writeFileSync(current.path, "external")
  await expect(restore()).rejects.toThrow("stale")
  expect(readFileSync(current.path, "utf8")).toBe("external")
  expect(readdirSync(bin).map((name) => readFileSync(join(bin, name), "utf8"))).toContain("old")
})

test("R02-AC3 Windows에서 사용 중인 대상은 갱신하거나 시도마다 사본을 남기지 않는다", async () => {
  const { current, candidate, bin } = await updatePair()
  const SystemRoot = process.env.SystemRoot
  if (!SystemRoot) throw new Error("Windows required")
  const cwd = join(SystemRoot, "System32", "WindowsPowerShell", "v1.0")
  const lock = spawn(
    join(cwd, "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; $f=[IO.File]::OpenRead($env:LOCK_PATH); [Console]::WriteLine('locked'); [Console]::ReadLine(); $f.Dispose()",
    ],
    { cwd, windowsHide: true, shell: false, env: { SystemRoot, LOCK_PATH: current.path } },
  )
  const exited = once(lock, "exit")
  try {
    const [ready] = await Promise.race([once(lock.stdout, "data"), exited])
    expect(String(ready).trim()).toBe("locked")
    await expect(omp.replace(current, candidate)).rejects.toThrow("busy")
    expect(readFileSync(current.path, "utf8")).toBe("old")
    expect(readdirSync(bin)).toEqual(["omp.exe"])
  } finally {
    lock.stdin.end("\n")
    await exited
  }
}, 15_000)
