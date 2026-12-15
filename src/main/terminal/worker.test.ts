import { EventEmitter } from "node:events"
import { expect, test, vi } from "vitest"
import { serve, type WorkerEvent, workerEvent } from "./worker"

const marker = `--omp-terminal-ready=${"d".repeat(64)}`
const start = {
  type: "start",
  file: "C:\\Windows\\System32\\cmd.exe",
  args: ["/d"],
  cwd: "D:\\작업 폴더",
  env: {
    SystemRoot: "C:\\Windows",
    PATH: "C:\\Windows\\System32",
    NoDefaultCurrentDirectoryInExePath: "1",
  },
  cols: 80,
  rows: 24,
}

function utility(args = [marker]) {
  const events: WorkerEvent[] = []
  const port = Object.assign(new EventEmitter(), {
    postMessage(event: unknown) {
      events.push(workerEvent.parse(event))
    },
  })
  const write = vi.fn()
  const resize = vi.fn()
  const output = new EventEmitter()
  const pause = vi.fn()
  const resume = vi.fn()
  const spawn = vi.fn(() => ({
    write,
    resize,
    pause,
    resume,
    onData(listener: (text: string) => void) {
      output.on("data", listener)
      return { dispose: () => output.off("data", listener) }
    },
    onExit(listener: (event: { exitCode: number }) => void) {
      output.on("exit", listener)
      return { dispose: () => output.off("exit", listener) }
    },
  }))
  const exit = vi.fn()
  serve(port, args, spawn, exit)
  return {
    port,
    events,
    spawn,
    exit,
    write,
    resize,
    pause,
    resume,
    send: (data: unknown) => port.emit("message", { data }),
    data: (text: string) => output.emit("data", text),
    end: (exitCode: number) => output.emit("exit", { exitCode }),
  }
}

test("R08-AC4: READY 후 첫 시작 지시만 지정된 위치·환경의 ConPTY에 전달한다", () => {
  const tab = utility()
  expect(tab.events).toEqual([{ type: "ready", marker }])
  expect(tab.spawn).not.toHaveBeenCalled()
  tab.send(start)
  expect(tab.events.at(-1)).toEqual({ type: "open" })
  expect(tab.spawn).toHaveBeenCalledWith(start.file, start.args, {
    env: start.env,
    cwd: start.cwd,
    cols: 80,
    rows: 24,
    useConpty: true,
  })
  tab.send({ type: "resize", cols: 113, rows: 37 })
  tab.send({ type: "input", text: "한글\r" })
  expect(tab.resize).toHaveBeenCalledWith(113, 37)
  expect(tab.write).toHaveBeenCalledWith("한글\r")
  tab.send(start)
  expect(tab.spawn).toHaveBeenCalledTimes(1)
  expect(tab.events.at(-1)).toEqual({ type: "error" })
  expect(tab.exit).toHaveBeenCalledWith(1)
})

test("R14-AC2: 권한 불명·닫힘·소유자 소실·대기 만료 뒤에는 셸을 시작하지 않는다", () => {
  vi.useFakeTimers()
  try {
    for (const args of [[], [marker, marker], [`${marker}x`]]) {
      const tab = utility(args)
      expect(tab.events).toEqual([{ type: "error" }])
      expect(tab.exit).toHaveBeenCalledWith(1)
    }
    for (const reason of ["close", "owner", "expired", "input", "alias", "leak"]) {
      const tab = utility()
      if (reason === "owner") tab.port.emit("close")
      if (reason === "close") tab.send({ type: "close" })
      if (reason === "expired") vi.advanceTimersByTime(15000)
      if (reason === "input") tab.send({ type: "input", text: "exit\r" })
      if (reason === "alias") tab.send({ ...start, file: "cmd.exe" })
      if (reason === "leak") tab.send({ ...start, env: { ...start.env, NODE_OPTIONS: "-r bad" } })
      expect(tab.exit).toHaveBeenCalledWith(reason === "close" ? 0 : 1)
      tab.send(start)
      expect(tab.spawn).not.toHaveBeenCalled()
      expect(tab.exit).toHaveBeenCalledTimes(1)
    }
  } finally {
    vi.useRealTimers()
  }
})

test("R08-AC6: 미확인 출력에 상한을 두고 누적 확인 뒤 끝 문자·종료 코드까지 순서대로 보낸다", () => {
  const tab = utility()
  tab.send(start)
  const text = `${"가".repeat(16383)}\u{20000}${"b".repeat(7 * 16384)}`
  tab.data(text)
  expect(tab.pause).toHaveBeenCalledTimes(1)
  expect(tab.events.at(-1)).toMatchObject({ type: "data", seq: 8 })
  tab.send({ type: "input", text: "\x03" })
  expect(tab.write).toHaveBeenCalledWith("\x03")
  tab.send({ type: "ack", seq: 5 })
  expect(tab.resume).toHaveBeenCalledTimes(1)
  tab.data("마지막")
  tab.end(17)
  const data = tab.events.filter((event) => event.type === "data")
  expect(data.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(data.every((event) => event.delivery === "ok" && event.text.isWellFormed())).toBe(true)
  expect(data.map((event) => event.text).join("")).toBe(`${text}마지막`)
  expect(tab.exit).not.toHaveBeenCalled()
  tab.send({ type: "ack", seq: 10 })
  expect(tab.events.at(-1)).toEqual({ type: "exit", seq: 11, code: 17 })
  expect(tab.exit).toHaveBeenCalledWith(0)
})

test("R08-AC6: 확인 지연 중 넘친 출력은 누락을 알리고 남은 끝부분을 종료보다 먼저 보낸다", () => {
  vi.useFakeTimers()
  try {
    const tab = utility()
    tab.send(start)
    for (let i = 0; i < 8; i++) tab.data("첫 부분")
    tab.data("가".repeat(512 * 1024))
    tab.data(`\u{20000}${"끝".repeat(128 * 1024 - 2)}`)
    tab.data("!")
    expect(tab.events.at(-1)).toMatchObject({ type: "data", seq: 8 })
    vi.advanceTimersByTime(500)
    expect(tab.resume).toHaveBeenCalled()
    tab.end(-1)
    tab.send({ type: "ack", seq: 8 })
    const tail = tab.events.slice(10).filter((event) => event.type === "data")
    expect(tail[0]).toMatchObject({ seq: 9, delivery: "lost" })
    expect(tail.every((event) => event.text.isWellFormed())).toBe(true)
    expect(tail.map((event) => event.text).join("")).toBe(`${"끝".repeat(128 * 1024 - 2)}!`)
    tab.send({ type: "ack", seq: 16 })
    expect(tab.events.at(-1)).toEqual({ type: "exit", seq: 17, code: -1 })
    expect(tab.exit).toHaveBeenCalledWith(0)
  } finally {
    vi.useRealTimers()
  }
})

test("R14-AC2: 종료 전 확인 대기 중에도 닫기·소유자 소실·잘못된 확인에서 즉시 정리한다", () => {
  for (const reason of ["close", "owner", "stale", "future"]) {
    const tab = utility()
    tab.send(start)
    tab.data("첫째")
    tab.send({ type: "ack", seq: 1 })
    tab.data("둘째")
    tab.end(0)
    if (reason === "close") tab.send({ type: "close" })
    if (reason === "owner") tab.port.emit("close")
    if (reason === "stale") tab.send({ type: "ack", seq: 1 })
    if (reason === "future") tab.send({ type: "ack", seq: 3 })
    expect(tab.exit).toHaveBeenCalledWith(reason === "close" ? 0 : 1)
    tab.send({ type: "ack", seq: 2 })
    expect(tab.events.some((event) => event.type === "exit")).toBe(false)
    expect(tab.exit).toHaveBeenCalledTimes(1)
  }
})
