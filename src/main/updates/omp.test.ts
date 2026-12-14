import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { BrowserWindow } from "electron"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import type { Operation } from "../../shared/ipc"
import { runtimeApi } from "../../shared/runtime-api"
import { openDatabase } from "../database"
import * as dialogs from "../dialogs"
import { DesktopError } from "../ipc"
import * as omp from "../omp/install"
import * as profile from "../omp/profile"
import { Rpc } from "../omp/rpc"
import * as windows from "../omp/signature"
import { Runtime } from "../runtime"
import { OmpUpdates } from "./omp"

const exe: omp.Executable = {
  path: "C:\\sample\\omp.exe",
  version: "19.9.1",
  identity: "file:1",
  source: "existing",
  sha256: "a".repeat(64),
}
const release: omp.Release = {
  version: "19.10.0",
  notes: "변경 사항",
  size: 4321,
  sha256: "b".repeat(64),
}

afterEach(() => vi.restoreAllMocks())

test("R02-AC3 선택 시 자동 조회와 수동 조회를 합치고, 더 높은 버전만 알린다", async () => {
  vi.spyOn(omp, "assertUnchanged").mockImplementation(() => {})
  const lookup = vi.fn(async () => release)
  const changed = vi.fn()
  const updates = new OmpUpdates(changed, lookup)
  await updates.check()
  expect(updates.state).toEqual({ state: "unselected" })
  expect(lookup).not.toHaveBeenCalled()
  updates.select(exe)
  expect(updates.state.state).toBe("checking")
  expect(lookup).toHaveBeenCalledOnce()
  const [manual] = await Promise.all([updates.foreground(), updates.check()])
  expect(manual).toEqual(release)
  expect(lookup).toHaveBeenCalledOnce()
  expect(updates.state).toEqual({
    state: "available",
    checkedAt: expect.any(Number),
    offer: {
      id: expect.any(String),
      current: exe.version,
      source: "existing",
      version: release.version,
      notes: release.notes,
      size: release.size,
    },
  })
  expect(changed).toHaveBeenCalled()
  updates.select({ ...exe })
  expect(lookup).toHaveBeenCalledOnce()
  for (const version of [release.version, "20.0.0"]) {
    updates.select({ ...exe, version })
    await updates.check()
    expect(updates.state).toEqual({ state: "current", checkedAt: expect.any(Number) })
  }
})

test("R02-AC3 같은 알림만 검토할 수 있고 버전·해시·크기·내용 변경은 재선택해야 한다", async () => {
  vi.spyOn(omp, "assertUnchanged").mockImplementation(() => {})
  const lookup = vi.fn(async () => ({ ...release }))
  const updates = new OmpUpdates(vi.fn(), lookup)
  updates.select(exe)
  await updates.check()
  const id = updates.state.offer?.id
  await expect(updates.foreground(id)).resolves.toEqual(release)
  expect(updates.state.offer?.id).toBe(id)
  let current = release
  for (const change of [
    { sha256: "c".repeat(64) },
    { size: 123 },
    { notes: "추가 변경" },
    { version: "20.0.0" },
    { version: exe.version },
  ]) {
    const previous = updates.state.offer?.id
    current = { ...current, ...change }
    lookup.mockResolvedValueOnce(current)
    await expect(updates.foreground(previous)).rejects.toThrow(/^stale$/)
    expect(updates.state.offer?.id).not.toBe(previous)
    await expect(updates.foreground(previous)).rejects.toThrow(/^stale$/)
  }
  expect(updates.state.state).toBe("current")
  expect(lookup).toHaveBeenCalledTimes(7)
})

test("R02-AC3 원래 설치본으로 돌아와도 이전 세대의 실패·알림을 채택하지 않는다", async () => {
  vi.spyOn(omp, "assertUnchanged").mockImplementation(() => {})
  const lookup = vi.fn(async () => release)
  const updates = new OmpUpdates(vi.fn(), lookup)
  updates.select(exe)
  await updates.check()
  const noticeId = updates.state.offer?.id
  const previous = Promise.withResolvers<omp.Release>()
  lookup.mockReturnValueOnce(previous.promise)
  const tick = updates.check()
  const review = updates.foreground(noticeId)
  updates.select({ ...exe, identity: "file:2" })
  updates.select(exe)
  await updates.check()
  expect(updates.state.offer?.id).not.toBe(noticeId)
  previous.reject(new Error("offline"))
  await expect(review).rejects.toThrow(/^stale$/)
  await tick
  expect(updates.state.state).toBe("available")
  await expect(updates.foreground(noticeId)).rejects.toThrow(/^stale$/)
})

test("R02-AC3 조회 중 파일이 바뀌면 알림을 폐기하고 같은 설치본은 재조회하지 않는다", async () => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-notice-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "omp.exe")
  writeFileSync(path, "old")
  vi.spyOn(windows, "signedVersion").mockResolvedValue(exe.version)
  const lookup = vi.fn(async () => release)
  const updates = new OmpUpdates(vi.fn(), lookup)
  updates.select(await omp.identify(dir, path))
  await updates.check()
  const review = updates.foreground(updates.state.offer?.id)
  writeFileSync(path, "different")
  await expect(review).rejects.toThrow(/^stale$/)
  expect(updates.state).toEqual({ state: "failed", checkedAt: expect.any(Number) })
  await updates.check()
  expect(lookup).toHaveBeenCalledTimes(2)
  expect(updates.state.state).toBe("failed")
})

async function runtimeFixture() {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-runtime-"))
  const db = openDatabase(home)
  onTestFinished(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const path = omp.managedPath(home, exe.version)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, "installed")
  vi.spyOn(windows, "signedVersion").mockResolvedValue(exe.version)
  const installed = await omp.identify(home, path)
  db.prepare("UPDATE appState SET runtimePath=?, runtimeIdentity=? WHERE id=1").run(
    path,
    installed.identity,
  )
  vi.spyOn(omp, "discover").mockResolvedValue([])
  vi.spyOn(profile, "readProfile").mockReturnValue({
    agent: home,
    fingerprint: "test",
    needsCatalog: false,
    chatSafe: true,
    watched: [],
  })
  vi.spyOn(Rpc, "start").mockResolvedValue({
    protocol: 2,
    request: async () => ({
      sessionId: "test",
      isStreaming: false,
      isSettled: true,
      dumpTools: [],
    }),
    close: async () => {},
  } as unknown as Rpc)
  const lookup = vi.spyOn(omp, "latest").mockResolvedValue(release)
  const confirm = vi.spyOn(dialogs, "confirm").mockResolvedValue()
  const install = vi.spyOn(omp, "install").mockRejectedValue(new Error("unexpected download"))
  const updates = new OmpUpdates(vi.fn(), lookup)
  const win = { isDestroyed: () => false } as BrowserWindow
  const runtime = new Runtime(win, db, home, () => true, updates)
  const handlers = new Map<string, unknown>()
  runtime.bind((op, run) => handlers.set(op.channel, run))
  function request<I, O>({ channel }: Operation<I, O>, input: I) {
    const handler = handlers.get(channel) as (input: I) => Promise<O>
    return handler(input)
  }
  return { updates, request, lookup, confirm, install, path, runtime }
}

test("R02-AC3 재시작 시 검증한 설치본만 자동 조회하고 복원하지 못하면 알림을 폐기한다", async () => {
  const { updates, request, lookup, path, runtime } = await runtimeFixture()
  const pending = Promise.withResolvers<omp.Release>()
  lookup.mockReturnValueOnce(pending.promise)
  const status = await request(runtimeApi.inspect, {})
  expect(status.current?.version).toBe(exe.version)
  expect(runtime.active).toBe(false)
  expect(lookup).toHaveBeenCalledOnce()
  const manual = request(runtimeApi.check, { target: "update" })
  await expect(request(runtimeApi.check, { target: "update" })).rejects.toThrow(/^busy$/)
  pending.resolve(release)
  expect((await manual).version).toBe(release.version)
  expect(lookup).toHaveBeenCalledOnce()
  const noticeId = updates.state.offer?.id
  expect(noticeId).toBeDefined()
  writeFileSync(path, "replaced")
  expect((await request(runtimeApi.inspect, {})).current).toBeUndefined()
  expect(updates.state).toEqual({ state: "unselected" })
  await expect(request(runtimeApi.check, { target: "update", noticeId })).rejects.toThrow(/^stale$/)
  expect((await request(runtimeApi.check, { target: "managed" })).version).toBe(release.version)
})

test("R02-AC3 설정·알림의 제안은 만료된 ID, 자동 조회 실패, 상대 제안의 취소로 소비되지 않는다", async () => {
  const { updates, request, lookup, confirm, install } = await runtimeFixture()
  await request(runtimeApi.inspect, {})
  const settings = await request(runtimeApi.check, { target: "managed" })
  const notice = await request(runtimeApi.check, {
    target: "update",
    noticeId: updates.state.offer?.id,
  })
  lookup.mockRejectedValueOnce(new Error("offline"))
  await updates.check()
  expect(updates.state).toEqual({ state: "failed", checkedAt: expect.any(Number) })
  await expect(request(runtimeApi.install, { releaseId: randomUUID() })).rejects.toThrow(/^stale$/)
  expect(confirm).not.toHaveBeenCalled()
  confirm.mockRejectedValue(new DesktopError("cancelled"))
  for (const { releaseId } of [notice, settings]) {
    await expect(request(runtimeApi.install, { releaseId })).rejects.toThrow(/^cancelled$/)
    await expect(request(runtimeApi.install, { releaseId })).rejects.toThrow(/^stale$/)
  }
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(install).not.toHaveBeenCalled()
})

test("R02-AC3 승인 중 같은 버전의 해시가 바뀌면 내려받지 않고 재승인을 요구한다", async () => {
  const { updates, request, lookup, confirm, install } = await runtimeFixture()
  await request(runtimeApi.inspect, {})
  await updates.check()
  const noticeId = updates.state.offer?.id
  const { releaseId } = await request(runtimeApi.check, { target: "update", noticeId })
  confirm.mockImplementationOnce(async () => {
    lookup.mockResolvedValue({ ...release, sha256: "f".repeat(64) })
  })
  await expect(request(runtimeApi.install, { releaseId })).rejects.toThrow(/^stale$/)
  await expect(request(runtimeApi.install, { releaseId })).rejects.toThrow(/^stale$/)
  expect(confirm).toHaveBeenCalledOnce()
  expect(install).not.toHaveBeenCalled()
  expect(updates.state.offer?.id).not.toBe(noticeId)
  await expect(request(runtimeApi.check, { target: "update", noticeId })).rejects.toThrow(/^stale$/)
})

test("R02-AC3 검토 후 파일이 바뀌면 승인창을 열지 않고 기존 알림을 무효화한다", async () => {
  const { updates, request, confirm, install, path } = await runtimeFixture()
  await request(runtimeApi.inspect, {})
  const { releaseId } = await request(runtimeApi.check, { target: "update" })
  expect(updates.state.state).toBe("available")
  writeFileSync(path, "different")
  await expect(request(runtimeApi.install, { releaseId })).rejects.toThrow(/^stale$/)
  expect(confirm).not.toHaveBeenCalled()
  expect(install).not.toHaveBeenCalled()
  expect(updates.state.offer).toBeUndefined()
})

test("R02-AC3 관리형 갱신 후 이전 설치본의 늦은 결과로 알림을 되살리지 않는다", async () => {
  const { updates, request, lookup, install } = await runtimeFixture()
  await request(runtimeApi.inspect, {})
  const { releaseId } = await request(runtimeApi.check, { target: "update" })
  const old = Promise.withResolvers<omp.Release>()
  let foreground: Promise<omp.Release> | undefined
  install.mockImplementationOnce(async (home, approved) => {
    lookup.mockReturnValueOnce(old.promise)
    foreground = updates.foreground()
    const path = omp.managedPath(home, approved.version)
    mkdirSync(dirname(path))
    writeFileSync(path, "updated")
    vi.mocked(windows.signedVersion).mockResolvedValueOnce(approved.version)
    return omp.identify(home, path)
  })
  const result = await request(runtimeApi.install, { releaseId })
  expect(result.current?.version).toBe(release.version)
  await updates.check()
  expect(updates.state).toEqual({ state: "current", checkedAt: expect.any(Number) })
  old.resolve({ ...release, version: "20.0.0" })
  await expect(foreground).rejects.toThrow(/^stale$/)
  expect(updates.state).toEqual({ state: "current", checkedAt: expect.any(Number) })
})

test("R02-AC3 알림 ID는 선택한 설치본의 갱신 요청에만 허용한다", () => {
  const requestId = randomUUID()
  const noticeId = randomUUID()
  const parse = (input: unknown) => runtimeApi.check.request.safeParse({ requestId, input }).success
  expect(parse({ target: "update", noticeId })).toBe(true)
  expect(parse({ target: "update", noticeId: "invalid" })).toBe(false)
  expect(parse({ target: "managed", noticeId })).toBe(false)
  expect(parse({ target: "managed" })).toBe(true)
})
