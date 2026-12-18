import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { expect, onTestFinished, test, vi } from "vitest"
import { filesApi } from "../shared/files"
import { runtimeApi } from "../shared/runtime-api"
import { openDatabase } from "./database"
import * as dialogs from "./dialogs"
import { DesktopError } from "./ipc"
import * as install from "./omp/install"
import { type Frame, Rpc } from "./omp/rpc"
import * as windows from "./omp/signature"
import { checkRestricted, Runtime } from "./runtime"
import type { Sessions } from "./sessions"
import { OmpUpdates } from "./updates/omp"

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
  const runtime = new Runtime(
    {} as BrowserWindow,
    undefined,
    "",
    () => true,
    new OmpUpdates(vi.fn()),
  )
  const release = vi.fn().mockRejectedValue(new Error("released"))
  const run = bind(runtime, {
    requireIdle() {
      throw new DesktopError("busy")
    },
    requireUpdate() {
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

const v0 = "691bdc9e554988fdaa74b6337c2f3d7873742452505c7c18a799e71667b3f4a3"
const v1 = "1404178962e67a778da5cbb4d83a4cae92e1e5cd56214caac8cd853fc1435107"
async function connected(version = "19.6.0", protocol = 2, sha256 = v0) {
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
  const identify = install.identify
  vi.spyOn(install, "identify").mockImplementation(async (userData, path) => ({
    ...(await identify(userData, path)),
    sha256,
  }))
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
  const updates = new OmpUpdates(vi.fn(), vi.fn().mockRejectedValue(new DesktopError("io")))
  const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  const runtime = new Runtime(
    { isDestroyed: () => false, webContents } as unknown as BrowserWindow,
    db,
    data,
    () => true,
    updates,
  )
  const run = bind(runtime)
  await run(runtimeApi.select)
  const open = (receive: (frame: Frame) => void = vi.fn()) =>
    runtime.startSession(cwd, "always-ask", randomUUID(), vi.fn(), receive)
  return { runtime, run, open, launch, cwd, exe, config, updates, webContents, home: data }
}

test("R12-AC1 프로필은 매번 승인받고 창을 떠났거나 홈이 바뀌면 결과를 보내지 않는다", async () => {
  const { run, webContents, home, cwd, config, launch } = await connected()
  const path = join(home, ".agents", "skills", "winter")
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, "SKILL.md"), "문서 내용은 반환하지 않는다")
  writeFileSync(config, "읽으면 실패하는 잘못된 설정: [")
  const confirm = vi.mocked(dialogs.confirm)
  confirm.mockClear()
  launch.mockClear()
  const inspect = () => run(filesApi.profileSkills)
  confirm.mockRejectedValueOnce(new DesktopError("cancelled"))
  await expect(inspect()).rejects.toThrow("cancelled")
  await expect(inspect()).resolves.toStrictEqual({ names: ["winter"], hidden: 0 })
  const pending = inspect()
  await expect(inspect()).rejects.toThrow("busy")
  webContents.emit("did-start-navigation")
  await expect(pending).rejects.toThrow("stale")
  confirm.mockImplementationOnce(async () => {
    process.env.HOME = process.env.USERPROFILE = cwd
  })
  await expect(inspect()).rejects.toThrow("stale")
  expect(confirm).toHaveBeenCalledTimes(4)
  expect(launch).not.toHaveBeenCalled()
})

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

test("R05-AC2·3 등록 요청을 한 검증 세션에만 질문과 승인 채널을 연다", async () => {
  const { runtime, launch, cwd, open } = await connected()
  await open()
  const question = { type: "extension_ui_request", id: "f", method: "form", html: "<form></form>" }
  const restricted = launch.mock.lastCall?.[3]
  expect(() => restricted?.(question)).toThrow("unsupported")
  expect(launch.mock.lastCall?.[4]?.args).not.toContain("--tools")
  const receive = vi.fn()
  const link = await runtime.startSession(cwd, "always-ask", randomUUID(), vi.fn(), receive, "plan")
  const args = launch.mock.lastCall?.[4]?.args ?? []
  expect(args).toContain("--no-tools")
  expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual([
    "--tools",
    "ask",
  ])
  const dispatch = launch.mock.lastCall?.[3]
  dispatch?.(question)
  expect(receive).toHaveBeenCalledWith(question)
  expect(() => dispatch?.({ type: "notice", source: "session-persistence" })).toThrow("io")
  // 제어 세션에서는 지원하지 않는 폼도 소유자에게 도착해야 취소 응답을 보낼 수 있다.
  dispatch?.({ ...question, method: "editor" })
  expect(receive).toHaveBeenLastCalledWith({ ...question, method: "editor" })
  expect(() => restricted?.(question)).toThrow("unsupported")
  await runtime.finish(link.rpc)
})

test("R05-AC2 지원하지 않는 서명에서 도구 등록을 요청하면 새 연결을 열지 않는다", async () => {
  const { runtime, launch, cwd } = await connected("19.6.0", 2, v1)
  const before = launch.mock.calls.length
  await expect(
    runtime.startSession(cwd, "always-ask", randomUUID(), vi.fn(), vi.fn(), "implement"),
  ).rejects.toMatchObject({ code: "unsupported" })
  expect(launch.mock.calls.length).toBe(before)
})
test.each([
  ["19.6.0", v0],
  ["19.6.1", v1],
] as const)(
  "R04-AC4 검증한 %s 읽기 전용 세션은 역할과 실제 적용한 전송 정책에 묶인다",
  async (version, hash) => {
    const { open, launch, cwd, exe, config } = await connected(version, 2, hash)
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
  },
)

test("R04-AC4 같은 설치본으로 재연결해도 이전 세대의 송신을 막고 실행 파일 변경도 감지한다", async () => {
  const { run, open, exe, runtime, updates, launch } = await connected()
  const previous = await open()
  await run(runtimeApi.select)
  expect(previous.chat?.check).toThrow("stale")
  const current = await open()
  await runtime.finish(current.rpc)
  expect(current.chat?.check).toThrow("disconnected")
  const next = await open()
  writeFileSync(exe, "different executable")
  expect(next.chat?.check).toThrow("stale")
  expect(runtime.status.current).toBeUndefined()
  expect(updates.state).toEqual({ state: "unselected" })
  const started = launch.mock.calls.length
  await expect(open()).rejects.toThrow("disconnected")
  expect(launch).toHaveBeenCalledTimes(started)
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
  ["19.6.0", 2, v1],
  ["19.6.1", 2, v0],
  ["19.6.2", 2, v1],
  ["19.6.0", 1, v0],
  ["19.6.1", 1, v1],
] as const)(
  "R04-AC4 검증 범위 밖인 %s · v%d에서는 T03 조회만 유지한다",
  async (version, protocol, hash) => {
    const { open, launch } = await connected(version, protocol, hash)
    const { rpc, chat } = await open()
    await checkRestricted(rpc)
    expect(chat).toBeUndefined()
    const args = launch.mock.lastCall?.[4]?.args
    expect(args).toContain("--no-tools")
    expect(args).not.toContain("--config")
  },
)

test.each([
  ["19.6.0", v0],
  ["19.6.1", v1],
])(
  "R11-AC6 %s의 설정 항목은 현재 선택만 확인하고 별도 세션이나 프로필을 열지 않는다",
  async (version, hash) => {
    const { runtime, run, launch, exe, config } = await connected(version, 2, hash)
    const selected = { candidateId: runtime.status.current?.candidateId }
    const starts = launch.mock.calls.length
    writeFileSync(config, "invalid: [")
    await expect(run(runtimeApi.settingsSource, selected)).resolves.toStrictEqual({ version })
    await expect(run(runtimeApi.settingsSource, { candidateId: randomUUID() })).rejects.toThrow(
      "stale",
    )
    await runtime.exclusive(async () => {
      await expect(run(runtimeApi.settingsSource, selected)).rejects.toThrow("busy")
    })
    writeFileSync(exe, "replaced installation")
    await expect(run(runtimeApi.settingsSource, selected)).rejects.toThrow("stale")
    expect(runtime.status.current).toBeUndefined()
    await expect(run(runtimeApi.settingsSource, selected)).rejects.toThrow("disconnected")
    expect(launch).toHaveBeenCalledTimes(starts)
  },
)

test("R11-AC6 버전이 맞아도 설치본 지문이 다르면 설정 항목을 주지 않는다", async () => {
  const { runtime, run } = await connected("19.6.0", 2, v1)
  await expect(
    run(runtimeApi.settingsSource, { candidateId: runtime.status.current?.candidateId }),
  ).rejects.toThrow("unsupported")
})

test("R11-AC6 설정 항목 조회는 설치 경로나 임의 키를 받지 않고 지원 버전만 내보낸다", () => {
  const requestId = randomUUID()
  const candidateId = randomUUID()
  const { request, response } = runtimeApi.settingsSource
  expect(request.safeParse({ requestId, input: { candidateId } }).success).toBe(true)
  for (const input of [
    {},
    { candidateId: "invalid" },
    { candidateId, path: "example.exe" },
    { candidateId, key: "live.apiKey" },
  ]) {
    expect(request.safeParse({ requestId, input }).success).toBe(false)
  }
  for (const data of [{ version: "20.0.0" }, { version: "19.6.1", path: "example.exe" }]) {
    expect(response.safeParse({ requestId, ok: true, data }).success).toBe(false)
  }
})

test.each([
  ["19.6.0", v0],
  ["19.6.1", v1],
] as const)("R11-AC7 %s 한 항목을 해당 설치본의 고정 메뉴에서만 읽는다", async (version, hash) => {
  const { runtime, launch, exe } = await connected(version, 2, hash)
  const target = { projectId: randomUUID(), workspaceId: randomUUID() }
  const key = { candidateId: runtime.status.current?.candidateId, ...target }
  const settingRecord = vi.fn((_target, _version, id) => ({ id, global: true, project: "unset" }))
  const run = bind(runtime, { settingRecord } as unknown as Sessions)
  const read = (id: string) => run(runtimeApi.settingRecord, { ...key, id })
  const starts = launch.mock.calls.length
  for (const id of [
    "steeringMode",
    "task.eager",
    "startup.changelogMode",
    "doubleEscapeAction",
    "display.toolActivity",
    "spelling.autocomplete",
    "secrets.enabled",
    "live.apiKey",
    "colorBlindMode",
    "theme.dark",
    "retry.maxRetries",
    "auth.unpausedProviders",
    "not.a.setting",
  ])
    await expect(read(id)).rejects.toThrow("unsupported")
  await expect(
    run(runtimeApi.settingRecord, { ...key, candidateId: randomUUID(), id: "tui.vimMode" }),
  ).rejects.toThrow("stale")
  await runtime.exclusive(async () => {
    await expect(read("tui.vimMode")).rejects.toThrow("busy")
  })
  expect(settingRecord).not.toHaveBeenCalled()
  if (version === "19.6.1") {
    await expect(read("out.enabled")).rejects.toThrow("unsupported")
    expect(settingRecord).not.toHaveBeenCalled()
  } else await expect(read("out.enabled")).resolves.toMatchObject({ global: true })
  await expect(read("tui.vimMode")).resolves.toStrictEqual({
    id: "tui.vimMode",
    global: true,
    project: "unset",
  })
  expect(settingRecord).toHaveBeenLastCalledWith(target, version, "tui.vimMode")
  settingRecord.mockImplementationOnce(() => {
    writeFileSync(exe, "replaced during inspect")
    return { id: "tui.vimMode", global: true, project: "unset" }
  })
  await expect(read("tui.vimMode")).rejects.toThrow("stale")
  await expect(read("tui.vimMode")).rejects.toThrow("disconnected")
  expect(launch).toHaveBeenCalledTimes(starts)
})

test("R11-AC7 한 항목의 키·종류·순번을 엄격히 대조하고 파일 정보는 전달하지 않는다", () => {
  const { request, response } = runtimeApi.settingRecord
  const requestId = randomUUID()
  const key = {
    candidateId: randomUUID(),
    projectId: randomUUID(),
    workspaceId: randomUUID(),
    id: "tui.autoGraph",
  }
  expect(request.safeParse({ requestId, input: key }).success).toBe(true)
  for (const extra of [
    { cwd: "example" },
    { hash: "private" },
    { candidateId: "other" },
    { workspaceId: null },
    ...[
      "",
      "__proto__",
      "a..b",
      "constructor.x",
      "foo.prototype",
      "a".repeat(101),
      "live.apiKey",
      "theme.dark",
      "steeringMode",
      "task.eager",
      "colorBlindMode",
    ].map((id) => ({ id })),
  ])
    expect(request.safeParse({ requestId, input: { ...key, ...extra } }).success).toBe(false)
  const data = { id: key.id, global: 3, project: "unknown" }
  const accepts = (value: unknown) =>
    response.safeParse({ requestId, ok: true, data: value }).success
  expect(accepts(data)).toBe(true)
  const numeric = { id: "tui.maxFps", global: 1, project: "outside" }
  expect(accepts(numeric)).toBe(true)
  for (const global of [4, 15, -1, 0.5, true, "15", "15 fps"])
    expect(accepts({ ...numeric, global })).toBe(false)
  expect(accepts({ ...data, project: "outside" })).toBe(false)
  expect(accepts({ id: "tui.vimMode", global: "outside", project: false })).toBe(false)
  for (const extra of [
    { path: "any" },
    { id: "live.apiKey" },
    { id: "tui.vimMode" },
    { global: "off" },
    { global: 4 },
    { global: 0.5 },
    { global: -1 },
    { project: false },
    { project: "private" },
  ])
    expect(accepts({ ...data, ...extra })).toBe(false)
})

test("R11-AC7 승인한 표가 없거나 다른 항목을 읽은 뒤에는 전역 비교를 시작하지 않는다", async () => {
  const { runtime } = await connected()
  const preview = vi.fn(() => ({
    id: "colorBlindMode",
    before: false,
    after: true,
    changed: true,
    project: "absent",
  }))
  const run = bind(runtime, {
    recordedSettings: () => ({ records: { global: readFields, project: readFields }, preview }),
    settingRecord: () => ({ id: "tui.vimMode", global: true, project: "unset" }),
  } as unknown as Sessions)
  const key = {
    candidateId: runtime.status.current?.candidateId,
    projectId: randomUUID(),
    workspaceId: randomUUID(),
  }
  const change = { id: "colorBlindMode", value: true }
  const input = { ...key, ...change }
  const op = runtimeApi.previewSetting
  await expect(run(op, input)).rejects.toThrow("stale")
  await run(runtimeApi.recordedSettings, key)
  await expect(run(op, { ...input, workspaceId: randomUUID() })).rejects.toThrow("stale")
  await run(runtimeApi.recordedSettings, key)
  await expect(run(op, { ...input, candidateId: randomUUID() })).rejects.toThrow("stale")
  await run(runtimeApi.recordedSettings, key)
  await run(runtimeApi.settingRecord, { ...key, id: "tui.vimMode" })
  await expect(run(op, input)).rejects.toThrow("stale")
  expect(preview).not.toHaveBeenCalled()
  await run(runtimeApi.recordedSettings, key)
  const data = { id: change.id, before: false, after: true, changed: true, project: "absent" }
  expect(await run(op, input)).toEqual(data)
  expect(preview).toHaveBeenCalledWith(change)
  const requestId = randomUUID()
  const preset = { ...input, id: "symbolPreset", value: "nerd" }
  const expected = {
    id: preset.id,
    before: "ascii",
    after: "nerd",
    changed: true,
    project: "unicode",
  }
  expect(op.request.safeParse({ requestId, input: preset }).success).toBe(true)
  expect(op.response.safeParse({ requestId, ok: true, data: expected }).success).toBe(true)
  for (const extra of [
    { before: false },
    { after: true },
    { project: "custom" },
    { project: false },
  ])
    expect(
      op.response.safeParse({ requestId, ok: true, data: { ...expected, ...extra } }).success,
    ).toBe(false)
  for (const extra of [
    { id: "symbolPreset" },
    { value: "true" },
    { scope: "project" },
    { value: "nerd" },
    { id: "symbolPreset", value: "custom" },
  ])
    expect(op.request.safeParse({ requestId, input: { ...input, ...extra } }).success).toBe(false)
  for (const extra of [
    { before: "absent" },
    { project: "raw" },
    { path: "config.yml" },
    { after: "nerd" },
  ])
    expect(
      op.response.safeParse({ requestId, ok: true, data: { ...data, ...extra } }).success,
    ).toBe(false)
})

const readFields = {
  colorBlindMode: true,
  "tui.scrollbar": false,
  "model.loopGuard.checkAssistantContent": "unset",
  symbolPreset: "nerd",
} as const

test("R11-AC7 설치본과 작업 위치가 일치하면 정해진 기록만 반환하고 호출 전후의 설치본을 대조한다", async () => {
  const { runtime, launch, exe } = await connected()
  const table = { records: { global: readFields, project: readFields }, preview: vi.fn() }
  const recordedSettings = vi.fn(() => table)
  const run = bind(runtime, { recordedSettings } as unknown as Sessions)
  const target = { projectId: randomUUID(), workspaceId: randomUUID() }
  const candidateId = runtime.status.current?.candidateId
  const key = { ...target, candidateId }
  const op = runtimeApi.recordedSettings
  const starts = launch.mock.calls.length
  await expect(run(op, { ...key, candidateId: randomUUID() })).rejects.toThrow("stale")
  await runtime.exclusive(async () => {
    await expect(run(op, key)).rejects.toThrow("busy")
  })
  expect(recordedSettings).not.toHaveBeenCalled()
  const data = await run(op, key)
  expect(data).toStrictEqual({ global: readFields, project: readFields })
  expect(recordedSettings).toHaveBeenCalledWith(target)
  recordedSettings.mockImplementationOnce(() => {
    writeFileSync(exe, "replaced during inspect")
    return table
  })
  await expect(run(op, key)).rejects.toThrow("stale")
  expect(runtime.status.current).toBeUndefined()
  await expect(run(op, key)).rejects.toThrow("disconnected")
  expect(recordedSettings).toHaveBeenCalledTimes(2)
  expect(launch).toHaveBeenCalledTimes(starts)
})

test("R11-AC7 버전만 일치하는 설치본은 프로젝트를 읽기 전에 거부한다", async () => {
  const { runtime } = await connected("19.6.0", 2, v1)
  const recordedSettings = vi.fn()
  const run = bind(runtime, { recordedSettings } as unknown as Sessions)
  await expect(
    run(runtimeApi.recordedSettings, {
      candidateId: runtime.status.current?.candidateId,
      projectId: randomUUID(),
      workspaceId: randomUUID(),
    }),
  ).rejects.toThrow("unsupported")
  expect(recordedSettings).not.toHaveBeenCalled()
})

test("R11-AC7 설정 기록은 세 ID 외의 입력과 범위 밖 키·임의 문자열·해시를 거절한다", () => {
  const op = runtimeApi.recordedSettings
  const requestId = randomUUID()
  const key = { candidateId: randomUUID(), projectId: randomUUID(), workspaceId: randomUUID() }
  expect(op.request.safeParse({ requestId, input: key }).success).toBe(true)
  for (const extra of [
    { candidateId: "invalid" },
    { projectId: "other" },
    { workspaceId: 0 },
    { cwd: "any" },
    { fingerprint: "raw" },
    { key: "secret" },
  ])
    expect(op.request.safeParse({ requestId, input: { ...key, ...extra } }).success).toBe(false)
  const reply = { requestId, ok: true, data: { global: readFields, project: readFields } }
  expect(op.response.safeParse(reply).success).toBe(true)
  for (const field of [
    { apiKey: true },
    { symbolPreset: "custom" },
    { colorBlindMode: "ascii" },
    { colorBlindMode: "outside" },
    { symbolPreset: "outside" },
    { "tui.scrollbar": null },
    { fingerprint: "raw" },
  ]) {
    expect(
      op.response.safeParse({
        ...reply,
        data: { ...reply.data, global: { ...readFields, ...field } },
      }).success,
    ).toBe(false)
  }
  expect(
    op.response.safeParse({ ...reply, data: { ...reply.data, path: "private" } }).success,
  ).toBe(false)
})
