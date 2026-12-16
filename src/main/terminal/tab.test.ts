import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { type UtilityProcess, utilityProcess } from "electron"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { Projects } from "../projects"
import { bind, marker, released } from "./guardian"
import { Leases } from "./leases"
import { shell } from "./shells"
import { startTab } from "./tab"
import type { WorkerCommand } from "./worker"

vi.mock("electron", () => ({ utilityProcess: { fork: vi.fn() } }))
vi.mock(import("./guardian"), async (original) => ({
  ...(await original()),
  bind: vi.fn(),
  released: vi.fn(),
}))
vi.mock("./shells", () => ({ shell: vi.fn() }))

const proof = {
  utilityPid: 41,
  utilityTime: "101",
  utilityImage: "0:21",
  helperPid: 42,
  helperTime: "102",
  helperImage: "0:22",
}
const helper = { path: "D:\\app\\terminal-job.exe", sha256: "a".repeat(64) }
const selected = {
  file: "C:\\Windows\\System32\\cmd.exe",
  args: ["/d"],
  env: { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32" },
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-tab-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  onTestFinished(() => db.close())
  const cwd = join(dir, "작업")
  mkdirSync(cwd)
  const projects = new Projects(db)
  const { workspaceId } = projects.accept(projects.candidate(cwd).candidateId)
  const leases = new Leases(db)
  const lease = leases.open(workspaceId, randomUUID(), randomUUID(), "cmd")
  const child = Object.assign(new EventEmitter(), {
    pid: proof.utilityPid,
    postMessage: vi.fn<(command: WorkerCommand) => void>(),
    kill: vi.fn(),
  })
  vi.mocked(utilityProcess.fork).mockReturnValue(child as unknown as UtilityProcess)
  const empty = Promise.withResolvers<boolean>()
  const job = { proof, ended: empty.promise, close: vi.fn(() => empty.promise) }
  vi.mocked(bind).mockResolvedValue(job)
  vi.mocked(released).mockResolvedValue(true)
  vi.mocked(shell).mockResolvedValue(selected)
  const check = vi.fn<() => void>()
  const data = vi.fn()
  const start = () => startTab({ helper, leases, lease, cwd, cols: 80, rows: 24, check, data })
  const message = (value: unknown) => child.emit("message", value)
  const hello = () => message({ type: "ready", marker: marker(lease.jobKey) })
  return { start, child, job, empty, message, hello, leases, lease, cwd, check, data }
}

afterEach(() => {
  vi.resetAllMocks()
  vi.useRealTimers()
})

describe.runIf(process.platform === "win32" && process.arch === "x64")("터미널 탭 수명", () => {
  test("R08-AC4: 소유 증거를 먼저 기록하고 마지막 출력 확인·종료·독립 관찰 후 지운다", async () => {
    const { start, child, empty, hello, message, leases, lease, cwd, data } = setup()
    const tab = start()
    const root = realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot")
    const system = join(root, "System32")
    expect(utilityProcess.fork).toHaveBeenCalledWith(join(__dirname, "pty.js"), [], {
      cwd: system,
      stdio: "pipe",
      env: { SystemRoot: root, WINDIR: root, PATH: system },
      execArgv: [marker(lease.jobKey)],
    })
    expect(bind).not.toHaveBeenCalled()
    expect(child.postMessage).not.toHaveBeenCalled()
    hello()
    await setImmediate()
    expect(bind).toHaveBeenCalledWith(helper, lease.jobKey, child.pid)
    expect(leases.pending()).toEqual([{ ...lease, proof }])
    expect(shell).toHaveBeenCalledWith("cmd", cwd)
    expect(child.postMessage).toHaveBeenCalledWith({
      type: "start",
      ...selected,
      cwd,
      cols: 80,
      rows: 24,
    })
    message({ type: "open" })
    await tab.ready
    const event = { type: "data", seq: 1, text: "끝", delivery: "lost" }
    message(event)
    expect(data).toHaveBeenCalledWith(event)
    tab.send({ type: "ack", seq: 1 })
    expect(child.postMessage).toHaveBeenLastCalledWith({ type: "ack", seq: 1 })
    message({ type: "exit", seq: 2, code: 17 })
    child.emit("exit", 0)
    await setImmediate()
    expect(released).not.toHaveBeenCalled()
    empty.resolve(true)
    expect(await tab.ended).toEqual({ code: 17, clean: true, released: true })
    expect(released).toHaveBeenCalledWith(helper, lease.jobKey, proof, "OBSERVE")
    expect(leases.pending()).toEqual([])
    expect(tab.close()).toBe(tab.ended)
    expect(child.kill).not.toHaveBeenCalled()
  })

  test("R14-AC2: 마지막 메시지만으로는 비정상 종료를 정상 회수로 표시하지 않는다", async () => {
    for (const failure of ["utility", "late", "timeout"]) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const { start, child, empty, hello, message } = setup()
      const tab = start()
      hello()
      await setImmediate()
      message({ type: "open" })
      await tab.ready
      message({ type: "exit", seq: 1, code: 0 })
      empty.resolve(true)
      await setImmediate()
      if (failure === "timeout") vi.advanceTimersByTime(5000)
      if (failure === "late") message({ type: "data", seq: 2, delivery: "ok", text: "잘못" })
      child.emit("exit", failure === "utility" ? 1 : 0)
      expect(await tab.ended).toEqual({ clean: false, released: true })
    }
  })

  test("R14-AC2: fork 직후 닫힌 탭은 늦게 시작된 대기 프로세스만 회수한다", async () => {
    const { start, child, hello, leases } = setup()
    Reflect.deleteProperty(child, "pid")
    const tab = start()
    expect(tab.close()).toBe(tab.ended)
    await expect(tab.ready).rejects.toThrow("cancelled")
    await setImmediate()
    expect(released).not.toHaveBeenCalled()
    expect(child.kill).not.toHaveBeenCalled()
    child.pid = proof.utilityPid
    child.emit("spawn")
    hello()
    expect(child.kill).toHaveBeenCalledOnce()
    child.emit("exit", 1)
    expect(await tab.close()).toEqual({ clean: false, released: true })
    expect(leases.pending()).toEqual([])
    expect(bind).not.toHaveBeenCalled()
  })

  test.each(["marker", "earlyData", "open", "error", "timeout"])(
    "R08-AC4: 대기 표식 확인 전 오류(%s)는 이후의 응답으로 복원되지 않는다",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const { start, child, hello, message, data } = setup()
      const tab = start()
      if (reason === "marker") message({ type: "ready", marker: marker("b".repeat(64)) })
      if (reason === "earlyData") message({ type: "data", seq: 1, text: "불명", delivery: "ok" })
      if (reason === "open") message({ type: "open" })
      if (reason === "error") child.emit("error", "FatalError", "위치", "원문")
      if (reason === "timeout") vi.advanceTimersByTime(15000)
      hello()
      child.emit("exit", 1)
      expect(await tab.ended).toEqual({ clean: false, released: true })
      await expect(tab.ready).rejects.toThrow(reason === "timeout" ? "timeout" : "io")
      expect(data).not.toHaveBeenCalled()
      expect(bind).not.toHaveBeenCalled()
      expect(child.postMessage).not.toHaveBeenCalled()
    },
  )

  test("R14-AC2: 결합 중 닫아도 늦은 증거를 기록하고 관찰 실패 시 남긴다", async () => {
    const { start, job, lease, leases, empty, hello, child } = setup()
    const pending = Promise.withResolvers<typeof job>()
    vi.mocked(bind).mockReturnValue(pending.promise)
    vi.mocked(released).mockResolvedValue(false)
    const tab = start()
    hello()
    await setImmediate()
    expect(bind).toHaveBeenCalledOnce()
    expect(tab.close()).toBe(tab.close())
    child.emit("exit", 1)
    await setImmediate()
    expect(released).not.toHaveBeenCalled()
    pending.resolve(job)
    await setImmediate()
    expect(job.close).toHaveBeenCalledOnce()
    empty.resolve(false)
    expect(await tab.ended).toEqual({ clean: false, released: false })
    expect(released).toHaveBeenCalledWith(helper, lease.jobKey, proof, "OBSERVE")
    expect(leases.pending()).toEqual([{ ...lease, proof }])
    expect(shell).not.toHaveBeenCalled()
    expect(child.postMessage).not.toHaveBeenCalled()
  })

  test.each(["failure", "stale", "wrongOwner", "alreadyDead", "replaced"])(
    "R08-AC4: 결합이나 소유권 확인 실패(%s) 뒤에는 시작 지시를 보내지 않는다",
    async (reason) => {
      const { start, job, child, empty, hello, lease, leases, check } = setup()
      const pending = Promise.withResolvers<typeof job>()
      vi.mocked(bind).mockReturnValue(pending.promise)
      const tab = start()
      hello()
      await setImmediate()
      if (reason === "stale") {
        check.mockImplementation(() => {
          throw new DesktopError("stale")
        })
      }
      if (reason === "wrongOwner") job.proof = { ...proof, utilityPid: 19 }
      if (reason === "alreadyDead") empty.resolve(false)
      if (reason === "replaced") leases.clear(lease)
      if (reason === "failure") pending.reject(new Error("노출 금지"))
      else pending.resolve(job)
      await setImmediate()
      expect(child.postMessage).not.toHaveBeenCalled()
      expect(tab.close()).toBe(tab.ended)
      child.emit("exit", 1)
      empty.resolve(true)
      await tab.ended
      await expect(tab.ready).rejects.toThrow(
        reason === "stale" || reason === "replaced" ? "stale" : "io",
      )
    },
  )

  test.each(["close", "revoke", "utility", "job", "pid", "duplicate"])(
    "R08-AC4: 셸 확인 중 소유 상태가 달라지면(%s) 대기 중인 시작을 취소한다",
    async (reason) => {
      const { start, child, check, empty, hello } = setup()
      const pending = Promise.withResolvers<typeof selected>()
      vi.mocked(shell).mockReturnValue(pending.promise)
      const tab = start()
      hello()
      await setImmediate()
      expect(shell).toHaveBeenCalledOnce()
      if (reason === "close") tab.close()
      if (reason === "revoke") {
        check.mockImplementation(() => {
          throw new DesktopError("stale")
        })
      }
      if (reason === "utility") child.emit("exit", 1)
      if (reason === "job") empty.resolve(false)
      if (reason === "pid") child.pid = 57
      if (reason === "duplicate") hello()
      pending.resolve(selected)
      await setImmediate()
      expect(child.postMessage).not.toHaveBeenCalled()
      child.emit("exit", 1)
      empty.resolve(true)
      expect(await tab.ended).toEqual({ clean: false, released: true })
      await expect(tab.ready).rejects.toBeInstanceOf(DesktopError)
    },
  )

  test("R14-AC2: 즉시 실패한 fork도 오류 원문 없이 정리하며 해제 실패를 보존한다", async () => {
    const { start, leases, lease } = setup()
    vi.mocked(utilityProcess.fork).mockImplementation(() => {
      throw new Error("노출 금지")
    })
    vi.spyOn(leases, "clear").mockImplementation(() => {
      throw new Error("저장 오류")
    })
    const tab = start()
    expect(await tab.ended).toEqual({ clean: false, released: false })
    await expect(tab.ready).rejects.toThrow("io")
    expect(leases.pending()).toEqual([lease])
    expect(tab.close()).toBe(tab.ended)
  })

  test("R14-AC2: 정상 동작 중 기한을 두지 않고 닫기 후 utility 종료 미확인은 보류한다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const { start, child, job, empty, hello, message, leases, lease } = setup()
    const tab = start()
    hello()
    await setImmediate()
    expect(() => tab.send({ type: "input", text: "미승인" })).toThrow("stale")
    message({ type: "open" })
    await tab.ready
    vi.advanceTimersByTime(60000)
    tab.send({ type: "input", text: "한글" })
    tab.send({ type: "resize", cols: 110, rows: 33 })
    expect(child.postMessage).toHaveBeenCalledWith({ type: "input", text: "한글" })
    expect(child.postMessage).toHaveBeenCalledWith({ type: "resize", cols: 110, rows: 33 })
    tab.close()
    expect(() => tab.send({ type: "input", text: "중단" })).toThrow("stale")
    await setImmediate()
    expect(job.close).toHaveBeenCalledOnce()
    empty.resolve(false)
    await setImmediate()
    expect(child.kill).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(5000)
    expect(await tab.ended).toEqual({ clean: false, released: false })
    child.emit("exit", 1)
    expect(leases.pending()).toEqual([{ ...lease, proof }])
    expect(released).not.toHaveBeenCalled()
  })

  test.each(["gap", "malformed", "duplicate", "earlyExit", "wrongExit"])(
    "R08-AC6: 잘못된 출력·종료 순서(%s)는 화면과 정상 종료로 전달하지 않는다",
    async (reason) => {
      const { start, child, empty, hello, message, data } = setup()
      const tab = start()
      hello()
      await setImmediate()
      message({ type: "open" })
      await tab.ready
      const event = { type: "data", seq: 1, delivery: "ok", text: "끝" }
      message(event)
      expect(() => tab.send({ type: "ack", seq: 2 })).toThrow("stale")
      if (reason !== "earlyExit") {
        tab.send({ type: "ack", seq: 1 })
        expect(() => tab.send({ type: "ack", seq: 1 })).toThrow("stale")
      }
      if (reason === "earlyExit") message({ type: "exit", seq: 2, code: 0 })
      if (reason === "wrongExit") message({ type: "exit", seq: 3, code: 0 })
      if (reason === "duplicate") message(event)
      if (reason === "gap") message({ ...event, seq: 3 })
      if (reason === "malformed") message({ ...event, seq: 2, extra: true })
      message({ ...event, seq: 2 })
      expect(data).toHaveBeenCalledOnce()
      expect(() => tab.send({ type: "input", text: "중단" })).toThrow("stale")
      child.emit("exit", 0)
      empty.resolve(true)
      expect(await tab.ended).toEqual({ clean: false, released: true })
    },
  )
})
