import { spawn } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PassThrough } from "node:stream"
import { expect, onTestFinished, test, vi } from "vitest"
import { maxFrameBytes } from "./frames"
import { type Frame, Rpc } from "./rpc"

test.each(["closing", "error"])(
  "R03-AC7 합성 연결이 %s 상태에 들어가면 종료 알림 전부터 새 요청을 거절한다",
  async (reason) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdin, stdout })
    const connected = Rpc.connect(child as unknown as Parameters<typeof Rpc.connect>[0], vi.fn())
    stdout.write(
      `${JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1], maxFrameBytes })}\n`,
    )
    const rpc = await connected
    expect(rpc.disconnected).toBe(false)
    const closing = reason === "closing" ? rpc.close() : undefined
    if (!closing) stdout.emit("error", new Error("단절"))
    expect(rpc.disconnected).toBe(true)
    await expect(rpc.request("get_state")).rejects.toMatchObject({ code: "disconnected" })
    if (closing) {
      stdout.end()
      await once(stdout, "end")
    }
    child.emit("close", 0)
    await closing
  },
)

function fixture(scenario = "v2", timeoutMs = 3000) {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-rpc-"))
  const child = spawn(process.execPath, [resolve("tests/fixtures/rpc.mjs"), scenario], {
    cwd,
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
    windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot },
  })
  const events: Frame[] = []
  const exits: boolean[] = []
  const closed = once(child, "close")
  onTestFinished(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
    rmSync(cwd, { recursive: true, force: true })
  })
  const event = Promise.withResolvers<Frame>()
  const connected = Rpc.connect(
    child,
    (frame) => {
      events.push(frame)
      event.resolve(frame)
    },
    { timeoutMs, onExit: (clean) => exits.push(clean) },
  )
  return { connected, events, exits, closed, child, firstEvent: event.promise }
}

test("R02-AC1 · R04 v2 협상, 다중행 한글·UI 입력 순서와 역순 응답을 보존하고 EOF까지 소비한다", async () => {
  const { connected, events, exits, child } = fixture()
  const rpc = await connected
  expect(rpc.protocol).toBe(2)
  expect(rpc.pid).toBe(child.pid)
  const message = "한글\n".repeat(200000)
  const result = await Promise.all([
    rpc.notify({ type: "extension_ui_response", id: "질문", value: "선택" }),
    rpc.request("prompt", { message }, "요청"),
    rpc.request("get_state"),
  ])
  expect(result).toEqual([
    undefined,
    { length: 600000, answer: { id: "질문", value: "선택" } },
    { isSettled: false },
  ])
  await rpc.close()
  expect(events).toEqual([{ type: "session_settled" }])
  expect(exits).toEqual([true])
})

test.each(["unsupported", "limit", "reject", "downgrade", "wrong-handshake", "premature"])(
  "R02-AC4 호환 협상이 어긋나면 %s 프로세스를 회수한 후에만 시작 실패를 반환한다",
  async (scenario) => {
    const { connected, exits, child, events } = fixture(scenario)
    await expect(connected).rejects.toMatchObject({ code: "unsupported", message: "unsupported" })
    expect(exits).toEqual([false])
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    expect(events).toEqual([])
  },
)

test.each(["silent", "stall-negotiation"])(
  "R02-AC4 %s 시작 대기 한도를 넘긴 자식을 회수한다",
  async (scenario) => {
    vi.useFakeTimers()
    try {
      const { connected, exits, firstEvent } = fixture(scenario)
      if (scenario === "stall-negotiation") await firstEvent
      vi.advanceTimersByTime(3000)
      await expect(connected).rejects.toMatchObject({ code: "timeout" })
      expect(exits).toEqual([false])
    } finally {
      vi.useRealTimers()
    }
  },
)

test("R02-AC4 존재하지 않는 실행 파일은 경로 노출 없이 실패한다", async () => {
  const events: Frame[] = []
  const cwd = mkdtempSync(join(tmpdir(), "desktop-missing-"))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  await expect(
    Rpc.start(join(cwd, "not-present.exe"), cwd, "always-ask", (frame) => events.push(frame)),
  ).rejects.toMatchObject({ code: "disconnected", message: "disconnected" })
  expect(events).toEqual([])
})

test.each(["id", "command", "malformed", "eof", "crash"])(
  "R02-AC4 · R04 %s 오류는 같은 요청 ID를 쓴 다른 연결과 섞이지 않는다",
  async (scenario) => {
    const bad = fixture(scenario)
    const other = fixture("v1")
    const [a, b] = await Promise.all([bad.connected, other.connected])
    expect(b.protocol).toBe(1)
    const pending = b.request("prompt", { message: "테스트" }, "같은")
    const results = await Promise.allSettled([
      a.request("prompt", { message: "실패" }, "같은"),
      a.request("get_state"),
    ])
    for (const result of results)
      expect(result).toMatchObject({ status: "rejected", reason: { code: "disconnected" } })
    await bad.closed
    expect(bad.exits).toEqual([false])
    expect(bad.events).toEqual([])
    await expect(a.request("get_state")).rejects.toMatchObject({ code: "disconnected" })
    await expect(b.request("get_state")).resolves.toEqual({ isSettled: false })
    await expect(pending).resolves.toEqual({ length: 3 })
    await b.close()
    expect(other.exits).toEqual([true])
  },
)

test("R02-AC4 시간 초과한 요청을 재생하지 않고 세대의 미결 요청을 함께 만료시킨다", async () => {
  const { connected, exits, closed } = fixture()
  const rpc = await connected
  vi.useFakeTimers()
  try {
    const result = Promise.allSettled([
      rpc.request("prompt", { message: "A" }),
      rpc.request("prompt", { message: "B" }),
    ])
    vi.advanceTimersByTime(3000)
    for (const rejection of await result)
      expect(rejection).toMatchObject({ status: "rejected", reason: { code: "timeout" } })
    await closed
    expect(exits).toEqual([false])
  } finally {
    vi.useRealTimers()
  }
})

test("R02-AC4 강제 종료는 EOF 대기 초과와 구별하며 상위에서 명시한 경우에만 수행한다", async () => {
  const { connected, exits } = fixture("stall-close")
  const rpc = await connected
  vi.useFakeTimers()
  try {
    const result = rpc.close()
    vi.advanceTimersByTime(3000)
    await expect(result).rejects.toMatchObject({ code: "timeout" })
    expect(exits).toEqual([])
  } finally {
    vi.useRealTimers()
  }
  await rpc.terminate()
  expect(exits).toEqual([false])
})

test.each(["truncated", "nonzero"])(
  "R02-AC4 %s 비정상 종료는 정상 회수로 표시하지 않는다",
  async (scenario) => {
    const { connected, exits } = fixture(scenario)
    const rpc = await connected
    await expect(rpc.close()).rejects.toMatchObject({ code: "disconnected" })
    expect(exits).toEqual([false])
  },
)

test("R02-AC4 막힌 파이프의 UI 답변은 전송 성공으로 처리하지 않는다", async () => {
  const { connected, exits, closed } = fixture("stall-write")
  const rpc = await connected
  vi.useFakeTimers()
  try {
    const written = rpc.notify({
      type: "extension_ui_response",
      id: "응답",
      value: "a".repeat(2 * 1024 * 1024),
    })
    vi.advanceTimersByTime(3000)
    await expect(written).rejects.toMatchObject({ code: "timeout" })
    await closed
    expect(exits).toEqual([false])
  } finally {
    vi.useRealTimers()
  }
})

test("R02-AC4 이미 보낸 요청 ID 재사용이나 잘못된 UI 답변을 차단하며 기존 응답은 보존한다", async () => {
  const { connected } = fixture()
  const rpc = await connected
  const first = rpc.request("prompt", { message: "A" }, "중복")
  await expect(rpc.request("prompt", { message: "BB" }, "중복")).rejects.toMatchObject({
    code: "invalid",
  })
  await expect(rpc.notify({ type: "prompt", id: "금지" })).rejects.toMatchObject({
    code: "invalid",
  })
  await expect(rpc.request("get_state")).resolves.toEqual({ isSettled: false })
  await expect(first).resolves.toEqual({ length: 1 })
  await rpc.close()
})

test("R02-AC4 중복 완료로 다른 응답을 잘못 연결하지 않는다", async () => {
  const { connected, exits, closed } = fixture()
  const rpc = await connected
  const pending = rpc.request("prompt", { message: "A" })
  const results = await Promise.allSettled([pending, rpc.request("abort")])
  expect(results[0]).toMatchObject({ status: "rejected", reason: { code: "disconnected" } })
  expect(results[1]).toMatchObject({ status: "fulfilled" })
  await closed
  expect(exits).toEqual([false])
})

test("R02-AC4 · R15-AC4 오류 원문 대신 허용한 원인만 구분하고 복구 가능한 거절은 연결을 유지한다", async () => {
  const { connected } = fixture()
  const rpc = await connected
  for (const [message, code] of [
    ["session_busy", "busy"],
    ["stale_cursor", "stale"],
    ["private detail", "io"],
  ]) {
    await expect(rpc.request("get_messages_page", { message })).rejects.toMatchObject({
      code,
      message: code,
    })
  }
  await expect(rpc.request("get_state")).resolves.toEqual({ isSettled: true })
  await rpc.close()
})

test("R05-AC1 호스트 요청에만 한정한 완료 또는 오류를 답하고 다른 명령은 거부한다", async () => {
  const { connected, exits } = fixture("host")
  const rpc = await connected
  for (const [id, text, isError] of [
    ["h1", "파일\n원문", false],
    ["h2", "denied", true],
  ] as const) {
    await rpc.hostResult(id, text, isError)
    await expect(rpc.request("get_state")).resolves.toEqual({ pending: id === "h1" ? 1 : 0 })
  }
  for (const [id, text] of [
    ["", "denied"],
    ["h3", "\ud800"],
    ["h4", "x".repeat(262145)],
  ] as const)
    await expect(rpc.hostResult(id, text, false)).rejects.toMatchObject({ code: "invalid" })
  await expect(
    rpc.notify({ type: "host_tool_result", id: "h1", result: {} }),
  ).rejects.toMatchObject({ code: "invalid" })
  await rpc.close()
  expect(exits).toEqual([true])
})
