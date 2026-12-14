import {
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { validToken } from "../../shared/consent"
import { within } from "../paths"
import { AccountStore, accounts, type Binding, credentials } from "./accounts"

const run = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({ execFile: run }))
vi.mock(import("node:fs"), async (original) => {
  const fs = await original()
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), renameSync: vi.fn(fs.renameSync) }
})
vi.mock("electron", () => ({
  app: { getPath: (key: string) => `C:\\Sandbox\\${key}` },
  ipcMain: {},
}))
vi.mock(import("../paths"), async (original) => ({
  ...(await original()),
  within: vi.fn(),
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

const token = `github_pat_${"a_5".repeat(10)}`
const owner: Binding = {
  source: "token",
  login: "owner",
  id: 41,
  token,
  expiresAt: 2_000_000_000_000,
}
const cli: Binding = { source: "gh", login: "a-user", id: 29 }

function sandbox() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-account-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

// OS API 경계만 대체한다. 합성 입력은 메모리에 남고 디스크에는 불투명한 번호만 기록된다.
function storage() {
  const values = new Map<number, string>()
  return {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => {
      const key = values.size + 1
      values.set(key, value)
      return Buffer.from([0, key])
    }),
    decryptString: vi.fn((bytes: Buffer) => {
      const value = bytes.length === 2 && bytes[0] === 0 && values.get(bytes[1] ?? 0)
      if (!value) throw new Error("damaged")
      return value
    }),
  }
}

test("R17-AC1 한 파일에 암호화한 선택을 재시작 뒤 복원하고 CLI로 바꾸면 토큰은 남기지 않는다", () => {
  const root = sandbox()
  const encryption = storage()
  const store = new AccountStore(root, encryption)
  expect(store.load()).toBeUndefined()
  store.save(owner)
  const files = readdirSync(root)
  expect(files).toHaveLength(1)
  const bytes = readFileSync(join(root, files[0] as string))
  expect(bytes.includes(token)).toBe(false)
  expect(bytes.includes(owner.login)).toBe(false)
  expect(new AccountStore(root, encryption).load()).toEqual(owner)
  store.save(cli)
  expect(readdirSync(root)).toEqual(files)
  expect(encryption.encryptString.mock.lastCall?.[0]).not.toContain(token)
  expect(new AccountStore(root, encryption).load()).toEqual(cli)
  store.clear()
  expect(new AccountStore(root, encryption).load()).toBeUndefined()
})

test("R17-AC1 암호화 불가·실패·평문 반환 때 이전 선택을 유지하고 오류에서 비밀을 제외한다", () => {
  const root = sandbox()
  const encryption = storage()
  const store = new AccountStore(root, encryption)
  store.save(cli)
  encryption.isEncryptionAvailable.mockReturnValue(false)
  expect(() => store.save(owner)).toThrow(/^disconnected$/)
  expect(() => store.load()).toThrow(/^disconnected$/)
  encryption.isEncryptionAvailable.mockReturnValue(true)
  encryption.encryptString.mockImplementationOnce(() => {
    throw new Error(token)
  })
  expect(() => store.save(owner)).toThrow(/^disconnected$/)
  encryption.encryptString.mockImplementationOnce((s) => Buffer.from(s))
  encryption.decryptString.mockImplementationOnce((b) => b.toString())
  expect(() => store.save(owner)).toThrow(/^disconnected$/)
  expect(readdirSync(root)).toHaveLength(1)
  expect(store.load()).toEqual(cli)
})

test("R17-AC1 동기화·게시 실패 시 이전 파일은 그대로 두고 직접 만든 임시 파일만 지운다", () => {
  const root = sandbox()
  const encryption = storage()
  const store = new AccountStore(root, encryption)
  store.save(cli)
  const files = readdirSync(root)
  for (const operation of [fsyncSync, renameSync]) {
    vi.mocked(operation).mockImplementationOnce(() => {
      throw new Error(token)
    })
    expect(() => store.save(owner)).toThrow(/^io$/)
    expect(readdirSync(root)).toEqual(files)
    expect(new AccountStore(root, encryption).load()).toEqual(cli)
  }
  vi.mocked(renameSync).mockImplementationOnce((temp) => {
    unlinkSync(temp)
    writeFileSync(temp, "foreign")
    throw new Error("commit failed")
  })
  expect(() => store.save(owner)).toThrow(/^io$/)
  const other = readdirSync(root).find((name) => !files.includes(name))
  expect(other).toBeDefined()
  expect(readFileSync(join(root, other as string), "utf8")).toBe("foreign")
  expect(store.load()).toEqual(cli)
})

test("R17-AC1 출처·대상·스키마·계정이 잘못된 보호 파일은 읽지 않고 명시적 해제만 허용한다", () => {
  const root = sandbox()
  const encryption = storage()
  const store = new AccountStore(root, encryption)
  for (const invalid of [
    { ...cli, token },
    { ...owner, token: undefined },
    { ...owner, token: "not-a-token" },
    { ...owner, id: 0 },
    { ...owner, login: "--user" },
    { ...owner, expiresAt: Number.MAX_SAFE_INTEGER },
  ])
    expect(() => store.save(invalid)).toThrow(/^invalid$/)
  expect(readdirSync(root)).toEqual([])
  store.save(owner)
  const text = encryption.encryptString.mock.calls[0]?.[0] as string
  for (const change of [
    { purpose: "project" },
    { schemaVersion: 2 },
    { repositoryId: 42 },
    { binding: { ...cli, token } },
    { extra: true },
  ]) {
    encryption.decryptString.mockReturnValueOnce(JSON.stringify({ ...JSON.parse(text), ...change }))
    expect(() => store.load()).toThrow(/^disconnected$/)
  }
  writeFileSync(join(root, readdirSync(root)[0] as string), Buffer.alloc(20_000))
  expect(() => store.load()).toThrow(/^disconnected$/)
  expect(readdirSync(root)).toHaveLength(1)
  store.clear()
  expect(readdirSync(root)).toEqual([])
})

test("R17-AC1 다른 선택과 교체된 파일, 하드 링크, 바뀐 보호 폴더를 덮어쓰거나 지우지 않는다", () => {
  const root = sandbox()
  const dir = join(root, "app")
  mkdirSync(dir)
  const encryption = storage()
  const store = new AccountStore(dir, encryption)
  store.save(owner)
  const rival = new AccountStore(dir, encryption)
  rival.load()
  rival.save(cli)
  expect(() => store.save(owner)).toThrow(/^conflict$/)
  expect(() => store.clear()).toThrow(/^conflict$/)
  expect(store.load()).toEqual(cli)
  const path = join(dir, readdirSync(dir)[0] as string)
  const other = join(root, "linked")
  linkSync(path, other)
  expect(() => store.load()).toThrow(/^disconnected$/)
  expect(() => store.clear()).toThrow(/^conflict$/)
  unlinkSync(other)
  const replacement = join(root, "old")
  renameSync(dir, replacement)
  mkdirSync(dir)
  expect(() => store.save(owner)).toThrow(/^conflict$/)
  expect(readdirSync(dir)).toEqual([])
  rmSync(dir, { recursive: true })
  symlinkSync(replacement, dir, "junction")
  expect(() => store.load()).toThrow(/^disconnected$/)
  expect(() => store.clear()).toThrow(/^conflict$/)
  expect(new AccountStore(replacement, encryption).load()).toEqual(cli)
})

const gh = "C:\\Program Files\\GitHub CLI\\gh.exe"

function command(output: string, error?: Error) {
  run.mockImplementationOnce((_file, _args, _options, done) => {
    done(error, Buffer.from(output), Buffer.from("private-stderr"))
    return { stdin: { end: vi.fn() } }
  })
}

function supported() {
  vi.mocked(within).mockReturnValue(gh)
  command("gh version 2.97.0 (2026-01-01)\n")
}

test("R17-AC1 기존 계정 조회는 신뢰한 CLI와 github.com의 성공한 계정명만 사용한다", async () => {
  for (const key of [
    "PATH",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_CONFIG_DIR",
    "HTTPS_PROXY",
    "GH_HOST",
    "GH_DEBUG",
    "ProgramFiles",
    "APPDATA",
  ])
    vi.stubEnv(key, "ambient-marker")
  supported()
  command(JSON.stringify(["first", "a-user", "first", "A-user"]))
  await expect(accounts()).resolves.toEqual(["first", "a-user"])
  expect(run).toHaveBeenCalledTimes(2)
  for (const [file, args, options] of run.mock.calls) {
    expect(file).toBe(gh)
    expect(options).toMatchObject({
      cwd: "C:\\Program Files\\GitHub CLI",
      shell: false,
      windowsHide: true,
      env: {
        APPDATA: "C:\\Sandbox\\appData",
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_PROMPT_DISABLED: "1",
        NO_COLOR: "1",
      },
    })
    expect(JSON.stringify({ args, options })).not.toContain("ambient-marker")
    expect(options.maxBuffer).toBeGreaterThan(0)
    expect(options.maxBuffer).toBeLessThanOrEqual(16 * 1024)
    expect(options.timeout).toBeGreaterThan(0)
    expect(options.timeout).toBeLessThanOrEqual(30_000)
  }
  expect(run.mock.calls[1]?.[1]).toEqual([
    "auth",
    "status",
    "--hostname",
    "github.com",
    "--json",
    "hosts",
    "--jq",
    expect.stringMatching(/github\.com.*success.*login/),
  ])
})

test("R17-AC1 선택한 계정만 지정해 조회하고 CLI 실패·잘못된 응답에 다른 계정으로 대체하지 않는다", async () => {
  await expect(credentials(owner)).resolves.toEqual({ source: "token", token })
  for (const invalid of [
    { ...cli, token },
    { ...cli, login: "-option" },
    { ...owner, token: "bad" },
  ])
    await expect(credentials(invalid)).rejects.toThrow(/^invalid$/)
  expect(run).not.toHaveBeenCalled()

  const userToken = `gho_${"b".repeat(36)}`
  supported()
  command(`${userToken}\r\n`)
  await expect(credentials(cli)).resolves.toEqual({ source: "gh", token: userToken })
  expect(run.mock.calls[1]?.[1]).toEqual([
    "auth",
    "token",
    "--hostname",
    "github.com",
    "--user",
    "a-user",
  ])
  for (const value of ["", `${userToken} `, `${userToken}\n${userToken}`, "not-a-token"]) {
    supported()
    command(value)
    await expect(credentials(cli)).rejects.toThrow(/^disconnected$/)
  }
  supported()
  command(userToken, new Error(userToken))
  await expect(credentials(cli)).rejects.toThrow(/^disconnected$/)
  expect(run).toHaveBeenCalledTimes(12)
  expect(JSON.stringify(run.mock.calls)).not.toContain(userToken)
})

test("R17-AC1 경로 우회·미지원 버전은 계정 접근 전에 차단하고 원문이나 잘못된 로그인은 반환하지 않는다", async () => {
  vi.mocked(within).mockReturnValue("C:\\Sandbox\\gh.exe")
  await expect(credentials(cli)).rejects.toThrow(/^denied$/)
  expect(run).not.toHaveBeenCalled()
  vi.mocked(within).mockReturnValue(gh)
  command("gh version 2.12.0 (2024-01-01)\n")
  await expect(credentials(cli)).rejects.toThrow(/^unsupported$/)
  expect(run).toHaveBeenCalledTimes(1)
  for (const value of [
    token,
    JSON.stringify(["a-user", token]),
    JSON.stringify({ login: "user", token }),
    JSON.stringify(Array(101).fill("user")),
  ]) {
    supported()
    command(value)
    await expect(accounts()).rejects.toThrow(/^unsupported$/)
  }
})

test("R17-AC1 보호 창에서 받은 세분화 토큰은 형식과 전체 길이를 그대로 검사한다", () => {
  for (const length of [20, 240]) expect(validToken(`github_pat_${"x".repeat(length)}`)).toBe(true)
  for (const value of [
    `github_pat_${"x".repeat(19)}`,
    `github_pat_${"x".repeat(241)}`,
    `ghp_${"a".repeat(36)}`,
    `gho_${"a".repeat(36)}`,
    `${token} `,
    `${token}\n`,
    `${token}\u0000`,
    `${token}가`,
  ])
    expect(validToken(value)).toBe(false)
})
