import { createHash } from "node:crypto"
import {
  existsSync,
  linkSync,
  mkdirSync,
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
import { basename, dirname, join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { chatPolicy, watchChat } from "./chat-policy"
import { readProfile } from "./profile"

function isolated() {
  const data = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-chat-"))
  onTestFinished(() => rmSync(data, { recursive: true, force: true }))
  return data
}

test("R04-AC4 모델·역할·권한은 덮지 않고 명령·자동 대체와 보조 발신을 끈다", () => {
  const data = isolated()
  const { file, args } = chatPolicy(data)
  expect(dirname(dirname(file))).toBe(data)
  const bytes = readFileSync(file)
  expect(basename(file)).toContain(createHash("sha256").update(bytes).digest("hex"))
  expect(args).toEqual(["--no-judge", "--no-spotlight", "--no-prewalk", "--config", file])
  expect(JSON.parse(bytes.toString("utf8"))).toEqual({
    retry: { enabled: false, modelFallback: false, usageAwareFallback: false },
    contextPromotion: { enabled: false },
    compaction: { enabled: false },
    spotlight: { experiment: { enabled: false } },
    models: { noJudge: true, noSpotlight: true, offline: true },
    interruptMode: "wait",
    magicKeywords: { enabled: false },
    images: { describeForTextModels: false },
    providers: { anthropic: { serverSideFallback: false } },
    mcp: { shared: false, enableProjectConfig: false },
    tools: { commands: false },
    ask: { timeout: 0, notify: "off" },
    advisor: { enabled: false },
    plan: { defaultOnStartup: false },
    skills: { enableSkillCommands: false },
    startup: { checkUpdate: false },
    autoResume: false,
    bash: { enabled: false, direnv: "off" },
    commands: { enableClaudeProject: false, enableOpencodeProject: false },
  })
})

test("R04-AC4 상위 폴더가 연결된 외부 위치에는 정책을 만들지 않는다", () => {
  const data = isolated()
  const outside = isolated()
  mkdirSync(join(outside, "app"))
  symlinkSync(outside, join(data, "redirect"), "junction")
  expect(() => chatPolicy(join(data, "redirect", "app"))).toThrow("profile")
  expect(readdirSync(join(outside, "app"))).toEqual([])
})

test("R04-AC4 같은 버전은 기존 단일 파일만 재사용하고 실행 중 같은 내용으로 교체해도 중단한다", () => {
  const data = isolated()
  const { file, check } = chatPolicy(data)
  const bytes = readFileSync(file)
  expect(chatPolicy(data).file).toBe(file)
  check()
  const prior = join(data, "old.json")
  renameSync(file, prior)
  writeFileSync(file, bytes)
  expect(check).toThrow("profile")
  linkSync(file, join(data, "alias"))
  expect(() => chatPolicy(data)).toThrow("profile")
  expect(readFileSync(prior)).toEqual(bytes)
})

test("R04-AC4 같은 정책 파일을 새 앱 폴더에 옮겨도 이전 세대의 범위가 아니다", () => {
  const root = isolated()
  const data = join(root, "app")
  mkdirSync(data)
  const { file, check } = chatPolicy(data)
  const old = join(root, "old")
  renameSync(data, old)
  mkdirSync(data)
  renameSync(join(old, basename(dirname(file))), dirname(file))
  expect(check).toThrow("profile")
})

test("R04-AC7 감시 직후 검사하고 같은 크기의 정책 변경은 한 번만 차단하며 변경본을 보존한다", async () => {
  const data = isolated()
  const { file, check } = chatPolicy(data)
  const verify = vi.fn(check)
  const blocked = vi.fn()
  const stop = watchChat([file, file], verify, blocked)
  onTestFinished(stop)
  expect(verify).toHaveBeenCalledTimes(1)
  expect(blocked).not.toHaveBeenCalled()
  const changed = readFileSync(file, "utf8").replace('"commands":false', '"commands":true ')
  writeFileSync(file, changed)
  await vi.waitFor(() => expect(blocked).toHaveBeenCalledTimes(1))
  expect(verify).toHaveBeenCalledTimes(2)
  expect(() => chatPolicy(data)).toThrow("profile")
  expect(readFileSync(file, "utf8")).toBe(changed)
})

test("R04-AC7 없는 설정 폴더가 생기면 새 폴더 안의 첫 설정 변경까지 감시한다", async () => {
  const home = isolated()
  const cwd = join(home, "작업")
  mkdirSync(cwd)
  const env = { HOME: home, USERPROFILE: home }
  const profile = readProfile(cwd, env)
  const verify = vi.fn(() => {
    if (readProfile(cwd, env).fingerprint !== profile.fingerprint) throw new Error("changed")
  })
  const blocked = vi.fn()
  onTestFinished(watchChat(profile.watched, verify, blocked))
  expect(blocked).not.toHaveBeenCalled()
  mkdirSync(profile.agent, { recursive: true })
  await vi.waitFor(() => expect(verify.mock.calls.length).toBeGreaterThan(1))
  expect(blocked).not.toHaveBeenCalled()
  writeFileSync(join(profile.agent, "config.yml"), "modelRoles: {default: local/beta}")
  await vi.waitFor(() => expect(blocked).toHaveBeenCalledTimes(1))
})

test("R04-AC7 정책 파일 대신 상위 폴더를 교체해도 송신을 차단한다", async () => {
  const data = isolated()
  const { file, check } = chatPolicy(data)
  const blocked = vi.fn()
  onTestFinished(watchChat([file], check, blocked))
  expect(blocked).not.toHaveBeenCalled()
  renameSync(dirname(file), join(data, "old"))
  mkdirSync(dirname(file))
  await vi.waitFor(() => expect(blocked).toHaveBeenCalledTimes(1))
})

test("R04-AC7 무관한 작업 폴더 쓰기는 재검사하지 않고 해제한 감시는 다시 호출하지 않는다", async () => {
  const data = isolated()
  const cwd = join(data, "작업")
  const exe = join(data, "omp.exe")
  mkdirSync(cwd)
  const verify = vi.fn(() => {
    if (existsSync(exe)) throw new Error("changed")
  })
  const blocked = vi.fn()
  const stop = watchChat([cwd, exe], verify, blocked)
  onTestFinished(stop)
  async function create(path: string) {
    const observed = vi.fn()
    onTestFinished(
      watchChat(
        [path],
        () => {
          if (existsSync(path)) throw new Error("changed")
        },
        observed,
      ),
    )
    writeFileSync(path, "new")
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1))
  }
  writeFileSync(join(cwd, "notes"), "unrelated")
  await create(join(data, "other"))
  stop()
  await create(exe)
  expect(verify).toHaveBeenCalledTimes(1)
  expect(blocked).not.toHaveBeenCalled()
})
