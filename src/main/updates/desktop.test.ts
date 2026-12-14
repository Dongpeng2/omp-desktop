import { generateKeyPairSync, hash, randomUUID, sign } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { confirm, loginToken } from "../dialogs"
import { AccountStore, type Binding } from "./accounts"
import { DesktopUpdates, type Distribution } from "./desktop"
import { download, identify, readSignature, releaseRows } from "./github"

vi.mock("../dialogs", () => ({ confirm: vi.fn(), loginToken: vi.fn() }))
vi.mock(import("./github"), async (original) => ({
  ...(await original()),
  identify: vi.fn(),
  releaseRows: vi.fn(),
  readSignature: vi.fn(),
  download: vi.fn(),
}))
vi.mock("electron", () => ({ ipcMain: {}, app: {}, shell: {} }))
afterEach(() => vi.resetAllMocks())

const keys = generateKeyPairSync("ed25519")
const key = keys.publicKey.export({ type: "spki", format: "pem" }).toString()
const token = `github_pat_${"t".repeat(30)}`
const binding: Binding = { source: "token", token, login: "owner", id: 77 }
const name = "OMP-Desktop-1.1.0-Portable-x64.exe"
const sha256 = hash("sha256", "abc")
const inventorySha256 = hash("sha256", "inventory")
const payload = Buffer.from(
  JSON.stringify({
    schemaVersion: 1,
    repositoryId: 1495813601,
    version: "1.1.0",
    channel: "stable",
    target: "Portable",
    platform: "win32-x64",
    name,
    size: 3,
    sha256,
    inventorySha256,
  }),
)
const signature = Buffer.from(
  JSON.stringify({
    payload: payload.toString("base64"),
    signature: sign(null, payload, keys.privateKey).toString("base64"),
  }),
)
const row = {
  id: 22,
  draft: false,
  prerelease: false,
  tag_name: "v1.1.0",
  body: "첫 항목\r\n두 번째 항목",
  assets: [
    { id: 11, name, size: 3, state: "uploaded" },
    { id: 12, name: `${name}.sig.json`, size: signature.length, state: "uploaded" },
  ],
}
function setup(saved = true) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-dist-"))
  onTestFinished(() => rmSync(root, { force: true, recursive: true }))
  const store = new AccountStore(root, {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value).reverse(),
    decryptString: (bytes) => Buffer.from(bytes).reverse().toString(),
  })
  if (saved) store.save(binding)
  const activate = vi.fn<Distribution["activate"]>()
  const file = { path: join(root, "owned.download"), dev: 4n, ino: 2n ** 53n + 1n }
  const prepare = vi.fn(async () => file)
  const drop = vi.fn(async () => {})
  const capacity = vi.fn(async (_bytes: number) => ({
    available: 7_000_000_000,
    required: 1_500_000_000,
  }))
  const requireIdle = vi.fn<() => void>()
  const host: Distribution = {
    requireIdle,
    target: "Portable",
    key,
    prepare,
    drop,
    destination: (release) => join(root, release.binary.name),
    capacity,
    activate,
  }
  vi.mocked(identify).mockResolvedValue({ id: 77, login: "owner" })
  vi.mocked(releaseRows).mockResolvedValue([row])
  vi.mocked(readSignature).mockResolvedValue(signature)
  vi.mocked(confirm).mockResolvedValue(undefined)
  const changed = vi.fn()
  const service = new DesktopUpdates(
    {} as BrowserWindow,
    () => true,
    "1.0.0",
    "stable",
    store,
    host,
    changed,
  )
  return { service, activate, root, store, changed, capacity, prepare, drop, file, requireIdle }
}

test("R17-AC2 확인이 겹쳐도 메타데이터만 요청하고 계정과 제안에는 인증값을 내보내지 않는다", async () => {
  const { service } = setup()
  await Promise.all([service.check(), service.check()])
  expect(releaseRows).toHaveBeenCalledTimes(1)
  expect(readSignature).not.toHaveBeenCalled()
  expect(download).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()
  expect(service.state).toMatchObject({
    state: "available",
    account: { login: "owner", source: "token" },
    offer: { version: "1.1.0" },
  })
  expect(JSON.stringify(service.state)).not.toContain(token)
})

test("R17-AC1 후보 계정의 최종 저장을 거절하면 이전 사용자 그대로, 접근 불일치는 자동 대체하지 않는다", async () => {
  const { service, store, root } = setup()
  const before = readFileSync(join(root, "desktop-update.bin"))
  vi.mocked(loginToken).mockResolvedValueOnce(`github_pat_${"q".repeat(30)}`)
  vi.mocked(identify).mockResolvedValue({ login: "other", id: 187 })
  vi.mocked(confirm).mockRejectedValueOnce(Object.assign(new Error(), { code: "cancelled" }))
  await expect(service.login()).rejects.toMatchObject({ code: "cancelled" })
  expect(store.load()).toEqual(binding)
  expect(readFileSync(join(root, "desktop-update.bin"))).toEqual(before)
  await service.check()
  expect(service.state).toMatchObject({ state: "denied" })
  expect(releaseRows).not.toHaveBeenCalled()
})

test("R17-AC2 가져오기와 계정 해제 뒤 늦은 성공은 이전 제안이나 갱신 권한을 살리지 못한다", async () => {
  const { service } = setup()
  const late = Promise.withResolvers<unknown[]>()
  vi.mocked(releaseRows).mockReturnValueOnce(late.promise)
  const attempt = service.check()
  await vi.waitFor(() => expect(releaseRows).toHaveBeenCalledTimes(1))
  service.channelChanged("beta")
  await service.check()
  const notice = service.state.offer
  expect(notice).toBeDefined()
  await service.disconnect()
  late.resolve([row])
  await attempt
  expect(service.state.account).toBeUndefined()
  expect(service.state.offer).toBeUndefined()
  await expect(service.update(notice?.id ?? randomUUID())).rejects.toMatchObject({ code: "stale" })
  expect(download).not.toHaveBeenCalled()
})

test("R17-AC2·3 현재 창에서 서명을 검토한 뒤 취소하면 실행 파일 요청과 적용은 모두 0건", async () => {
  const { service, activate, prepare } = setup()
  await service.check()
  vi.mocked(confirm).mockRejectedValueOnce(Object.assign(new Error(), { code: "cancelled" }))
  await expect(service.update(service.state.offer?.id ?? "")).rejects.toMatchObject({
    code: "cancelled",
  })
  expect(readSignature).toHaveBeenCalledTimes(1)
  expect(prepare).not.toHaveBeenCalled()
  expect(JSON.stringify(vi.mocked(confirm).mock.calls[0])).toContain(sha256)
  expect(vi.mocked(confirm).mock.calls[0]?.[2].fields).toContainEqual(
    expect.objectContaining({ value: "첫 항목 · 두 번째 항목" }),
  )
  expect(download).not.toHaveBeenCalled()
  expect(activate).not.toHaveBeenCalled()
})

test("R17-AC3 승인 중 자산이 바뀌면 이전 서명으로 실행 파일을 받지 않는다", async () => {
  const { service } = setup()
  await service.check()
  vi.mocked(confirm).mockImplementationOnce(async () => {
    vi.mocked(releaseRows).mockResolvedValue([{ ...row, id: 99 }])
  })
  await expect(service.update(service.state.offer?.id ?? "")).rejects.toMatchObject({
    code: "stale",
  })
  expect(download).not.toHaveBeenCalled()
  expect(service.state.offer).toBeUndefined()
  expect(service.state.state).toBe("changed")
})

test("R17-AC3 승인 도중 여유 공간이 사라지면 파일을 받지 않는다", async () => {
  const { service, capacity, activate } = setup()
  await service.check()
  vi.mocked(confirm).mockImplementationOnce(async () => {
    capacity.mockRejectedValueOnce(new Error("space"))
  })
  await expect(service.update(service.state.offer?.id ?? "")).rejects.toThrow("space")
  expect(JSON.stringify(vi.mocked(confirm).mock.calls[0])).toContain("1,500,000,000")
  expect(download).not.toHaveBeenCalled()
  expect(activate).not.toHaveBeenCalled()
})

test("R17-AC2 저장된 계정 신원이 바뀌면 이전 인증을 재사용하지 않는다", async () => {
  const { service, root } = setup()
  await service.check()
  vi.mocked(identify).mockClear()
  writeFileSync(join(root, "desktop-update.bin"), "not an envelope")
  await service.check()
  expect(identify).not.toHaveBeenCalled()
  expect(service.state.offer).toBeUndefined()
})
test("R17-AC3 수신 크기나 해시 불일치는 네트워크 오류가 아닌 검증 차단으로 남긴다", async () => {
  const { service, activate } = setup()
  await service.check()
  vi.mocked(download).mockRejectedValueOnce(Object.assign(new Error(), { code: "conflict" }))
  await expect(service.update(service.state.offer?.id ?? "")).rejects.toMatchObject({
    code: "conflict",
  })
  expect(service.state.state).toBe("unverified")
  expect(service.state.offer).toBeUndefined()
  expect(activate).not.toHaveBeenCalled()
})

test("R17-AC3 다운로드가 실패하면 승인으로 예약한 파일만 돌려주고 다시 확인할 수 있다", async () => {
  const { service, drop, file, activate } = setup()
  await service.check()
  vi.mocked(download).mockRejectedValueOnce(new Error("transport"))
  await expect(service.update(service.state.offer?.id ?? "")).rejects.toThrow("transport")
  expect(service.state.state).toBe("interrupted")
  expect(activate).not.toHaveBeenCalled()
  expect(drop).toHaveBeenCalledWith(file.path)
  await service.check()
  expect(service.state.offer?.version).toBe("1.1.0")
})

test("R17-AC4 보류 후 같은 태그·자산 번호로 다른 파일이 서명되면 이전 제안으로 승인하지 않는다", async () => {
  const { service, requireIdle } = setup()
  await service.check()
  requireIdle.mockImplementationOnce(() => {
    throw Object.assign(new Error("busy"), { code: "busy" })
  })
  await expect(service.update(service.state.offer?.id ?? "")).rejects.toMatchObject({
    code: "busy",
  })
  const revised = Buffer.from(payload.toString().replace(sha256, hash("sha256", "xyz")))
  vi.mocked(readSignature).mockResolvedValueOnce(
    Buffer.from(
      JSON.stringify({
        payload: revised.toString("base64"),
        signature: sign(null, revised, keys.privateKey).toString("base64"),
      }),
    ),
  )
  await expect(service.update(service.state.offer?.id ?? "")).rejects.toMatchObject({
    code: "stale",
  })
  expect(service.state.state).toBe("changed")
  expect(confirm).not.toHaveBeenCalled()
  expect(download).not.toHaveBeenCalled()
})

test("R17-AC4 서명까지 확인한 뒤 작업 중이면 같은 제품의 새 제안으로만 다시 검토한다", async () => {
  const { service, requireIdle, activate } = setup()
  await service.check()
  const offer = service.state.offer
  requireIdle.mockImplementationOnce(() => {
    throw Object.assign(new Error("busy"), { code: "busy" })
  })
  await expect(service.update(offer?.id ?? "")).rejects.toMatchObject({ code: "busy" })
  expect(service.state.offer).toMatchObject({ version: offer?.version, id: expect.any(String) })
  const next = service.state.offer?.id
  expect(next).not.toBe(offer?.id)
  await expect(service.update(offer?.id ?? "")).rejects.toMatchObject({ code: "stale" })
  expect(confirm).not.toHaveBeenCalled()
  expect(activate).not.toHaveBeenCalled()
  await service.update(next ?? "")
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(activate).toHaveBeenCalledTimes(1)
})
test.each(["제안", "준비"])(
  "R04·R17 %s 중 작업을 시작하면 승인·다운로드를 진행하지 않는다",
  async (when) => {
    const { service, requireIdle, activate, prepare, drop, file } = setup()
    await service.check()
    let active = when === "제안"
    requireIdle.mockImplementation(() => {
      if (active) throw Object.assign(new Error("busy"), { code: "busy" })
    })
    prepare.mockImplementationOnce(async () => {
      active = true
      return file
    })
    await expect(service.update(service.state.offer?.id ?? "")).rejects.toMatchObject({
      code: "busy",
    })
    expect(vi.mocked(confirm)).toHaveBeenCalledTimes(when === "제안" ? 0 : 1)
    expect(download).not.toHaveBeenCalled()
    expect(activate).not.toHaveBeenCalled()
    expect(drop).toHaveBeenCalledTimes(when === "제안" ? 0 : 1)
    expect(service.state.state).toBe("deferred")
  },
)
test("R17-AC4 승인한 파일이라도 적용 직전 보류되면 새 승인 없이는 자동 실행하지 않는다", async () => {
  const { service, activate, drop, file } = setup()
  await service.check()
  const id = service.state.offer?.id ?? ""
  activate.mockRejectedValueOnce(Object.assign(new Error(), { code: "busy" }))
  await expect(service.update(id)).rejects.toMatchObject({ code: "busy" })
  expect(download).toHaveBeenCalledTimes(1)
  expect(activate).toHaveBeenCalledTimes(1)
  expect(service.state.state).toBe("deferred")
  expect(drop).toHaveBeenCalledWith(file.path)
  await expect(service.update(id)).rejects.toMatchObject({ code: "stale" })
  await service.check()
  expect(service.state.offer?.id).not.toBe(id)
  expect(activate).toHaveBeenCalledTimes(1)
})
