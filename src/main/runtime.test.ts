import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { expect, onTestFinished, test, vi } from "vitest"
import { runtimeApi } from "../shared/runtime-api"
import { openDatabase } from "./database"
import * as dialogs from "./dialogs"
import { DesktopError } from "./ipc"
import { type Frame, Rpc } from "./omp/rpc"
import * as windows from "./omp/signature"
import { checkRestricted, Runtime } from "./runtime"
import type { Sessions } from "./sessions"

function bind(runtime: Runtime, sessions?: Sessions) {
  const handlers = new Map<string, (input: unknown) => unknown>()
  runtime.bind((op, run) => {
    handlers.set(op.channel, run as (input: unknown) => unknown)
  }, sessions)
  return async (op: { channel: string }, input: unknown = {}) => {
    const run = handlers.get(op.channel)
    if (!run) throw new Error(op.channel)
    return run(input)
  }
}

test("R04-AC4 작업 중에는 연결을 해제하거나 설치본 변경을 시작하지 않는다", async () => {
  const runtime = new Runtime({} as BrowserWindow, undefined, "", () => true)
  const release = vi.fn().mockRejectedValue(new Error("released"))
  const run = bind(runtime, {
    requireIdle() {
      throw new DesktopError("busy")
    },
    release,
  } as unknown as Sessions)
  await expect(run(runtimeApi.inspect)).rejects.toThrow("busy")
  await expect(run(runtimeApi.select, { candidateId: "old" })).rejects.toThrow("busy")
  await expect(run(runtimeApi.install, { releaseId: "old" })).rejects.toThrow("busy")
  expect(release).not.toHaveBeenCalled()
  expect(runtime.active).toBe(false)
})

async function connected(version = "19.6.0", protocol = 2) {
  const data = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-runtime-"))
  const db = openDatabase(data)
  const env = process.env
  onTestFinished(() => {
    process.env = env
    vi.restoreAllMocks()
    db.close()
    rmSync(data, { recursive: true, force: true })
  })
  process.env = { HOME: data, USERPROFILE: data }
  const cwd = join(data, "작업")
  const exe = join(data, "omp.exe")
  const agent = join(data, ".omp", "agent")
  const config = join(agent, "config.yml")
  mkdirSync(cwd)
  mkdirSync(agent, { recursive: true })
  writeFileSync(config, "modelRoles: {default: local/group/alpha}")
  writeFileSync(exe, "isolated")
  vi.spyOn(windows, "signedVersion").mockResolvedValue(version)
  vi.spyOn(dialogs, "choose").mockResolvedValue(exe)
  vi.spyOn(dialogs, "confirm").mockResolvedValue(undefined)
  const launch = vi.spyOn(Rpc, "start").mockImplementation(async (_, dir, _mode, emit, options) => {
    if (dir === cwd) emit({ type: "notice", source: "startup" })
    return {
      protocol,
      request: async () => ({
        sessionId: "probe",
        isStreaming: false,
        isSettled: true,
        dumpTools: [],
      }),
      close: async () => options?.onExit?.(true),
    } as unknown as Rpc
  })
  const runtime = new Runtime({ isDestroyed: () => false } as BrowserWindow, db, data, () => true)
  const run = bind(runtime)
  await run(runtimeApi.select)
  const open = (receive: (frame: Frame) => void = vi.fn()) =>
    runtime.startSession(cwd, "always-ask", randomUUID(), vi.fn(), receive)
  return { runtime, run, open, launch, cwd, exe, config }
}

test("R04-AC5 세션마다 기동 중과 연결 후의 이벤트를 구분하고 저장 실패는 먼저 차단한다", async () => {
  const { open, launch } = await connected()
  const first = vi.fn()
  const second = vi.fn()
  await open(first)
  const emit = launch.mock.lastCall?.[3]
  await open(second)
  emit?.({ type: "message_update", id: "A" })
  expect(() => emit?.({ type: "notice", source: "session-persistence" })).toThrow("io")
  expect(first.mock.calls).toEqual([
    [{ type: "notice", source: "startup" }],
    [{ type: "message_update", id: "A" }],
  ])
  expect(second.mock.calls).toEqual([[{ type: "notice", source: "startup" }]])
})

test("R04-AC4 검증한 읽기 전용 세션은 역할과 실제 적용한 전송 정책에 묶인다", async () => {
  const { open, launch, cwd, exe, config } = await connected()
  expect(launch.mock.lastCall?.[4]?.args).not.toContain("--config")
  const { chat } = await open()
  expect(chat?.initial).toEqual({ provider: "local", id: "group/alpha" })
  const args = launch.mock.lastCall?.[4]?.args ?? []
  expect(args).toEqual(
    expect.arrayContaining([
      "--no-tools",
      "--no-extensions",
      "--offline",
      "--no-judge",
      "--no-spotlight",
      "--no-prewalk",
      "--config",
    ]),
  )
  const file = args[args.indexOf("--config") + 1]
  if (!file || !chat) throw new Error("policy")
  expect(chat.paths).toEqual(expect.arrayContaining([cwd, exe, file, config, join(cwd, ".env")]))
  chat.check()
  writeFileSync(file, "{}")
  expect(chat.check).toThrow("profile")
})

test("R04-AC4 같은 설치본으로 재연결해도 이전 세대의 송신을 막고 실행 파일 변경도 감지한다", async () => {
  const { run, open, exe, runtime } = await connected()
  const previous = await open()
  await run(runtimeApi.select)
  expect(previous.chat?.check).toThrow("stale")
  const current = await open()
  await runtime.finish(current.rpc)
  expect(current.chat?.check).toThrow("disconnected")
  const next = await open()
  writeFileSync(exe, "different executable")
  expect(next.chat?.check).toThrow("stale")
  await expect(open()).rejects.toThrow("stale")
})

test("R04-AC4 기동 도중 같은 경로의 작업 폴더가 바뀌면 새 연결을 회수한다", async () => {
  const { open, cwd, runtime } = await connected()
  await expect(
    open(() => {
      renameSync(cwd, `${cwd}-previous`)
      mkdirSync(cwd)
    }),
  ).rejects.toThrow("conflict")
  expect(runtime.pids).toEqual([])
})

test("R04-AC4 기동에 사용한 환경과 프로필을 다시 검사하고 안전하지 않은 환경은 조회만 허용한다", async () => {
  const { open, cwd, config } = await connected()
  const original = await open()
  process.env.PI_NATIVES_DIR = join(cwd, "other")
  expect(original.chat?.check).toThrow("conflict")
  const replacement = await open()
  writeFileSync(config, "model: {default: local/alpha}")
  expect(replacement.chat?.check).toThrow("conflict")
  const { chat } = await open()
  expect(chat).toBeDefined()
  expect(chat?.initial).toBeUndefined()
  process.env.PI_SPOTLIGHT_EXPERIMENT = "1"
  expect(chat?.check).toThrow("profile")
  expect((await open()).chat).toBeUndefined()
})

test.each([
  ["19.6.1", 2],
  ["19.6.0", 1],
] as const)(
  "R04-AC4 검증 범위 밖인 %s · v%d에서는 T03 조회만 유지한다",
  async (version, protocol) => {
    const { open, launch } = await connected(version, protocol)
    const { rpc, chat } = await open()
    await checkRestricted(rpc)
    expect(chat).toBeUndefined()
    const args = launch.mock.lastCall?.[4]?.args
    expect(args).toContain("--no-tools")
    expect(args).not.toContain("--config")
  },
)
