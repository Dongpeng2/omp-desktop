import { realpathSync } from "node:fs"
import { join } from "node:path"
import { type UtilityProcess, utilityProcess } from "electron"
import { DesktopError } from "../ipc"
import { bind, type Helper, marker, type Proof, released } from "./guardian"
import type { Lease, Leases } from "./leases"
import { shell } from "./shells"
import { type WorkerCommand, type WorkerEvent, workerCommand, workerEvent } from "./worker"

type Result = { code?: number; clean: boolean; released: boolean }
export type Tab = {
  ready: Promise<void>
  ended: Promise<Result>
  send(command: Extract<WorkerCommand, { type: "input" | "resize" | "ack" }>): void
  close(): Promise<Result>
}

export function startTab(opts: {
  helper: Helper
  leases: Leases
  lease: Lease
  cwd: string
  cols: number
  rows: number
  check: () => void
  data: (event: Extract<WorkerEvent, { type: "data" }>) => void
}): Tab {
  const { helper, leases, cwd, cols, rows } = opts
  let lease = opts.lease
  let child: UtilityProcess | undefined
  let expectedMarker: string
  let job: { proof: Proof; ended: Promise<boolean>; close(): Promise<boolean> } | undefined
  let phase: "waiting" | "binding" | "starting" | "open" | "draining" | "closed" = "waiting"
  let seq = 0
  let ack = 0
  let code: number | undefined
  let clean = false
  let empty = false
  let exited = false
  const hello = Promise.withResolvers<number | undefined>()
  const ready = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const exit = Promise.withResolvers<void>()
  let timer = setTimeout(timeout, 15000)

  function timeout() {
    stop(new DesktopError("timeout"))
  }

  function stop(error?: unknown) {
    if (phase === "closed") return
    if (phase === "waiting") hello.resolve(undefined)
    if (phase !== "open" && phase !== "draining") {
      ready.reject(new DesktopError(error instanceof DesktopError ? error.code : "io"))
    }
    phase = "closed"
    clearTimeout(timer)
    stopped.resolve()
  }

  function observe(ok: boolean) {
    if (!ok || phase !== "draining") return stop()
    if (empty && exited) {
      clean = true
      stop()
    }
  }

  function check(pid: number) {
    opts.check()
    if (phase === "closed" || child?.pid !== pid) throw new DesktopError("stale")
  }

  function message(value: unknown) {
    if (phase === "closed" || !child) return
    try {
      const event = workerEvent.parse(value)
      if (event.type === "ready" && phase === "waiting" && child.pid) {
        if (event.marker !== expectedMarker) return stop()
        phase = "binding"
        hello.resolve(child.pid)
      } else if (event.type === "open" && phase === "starting" && job) {
        check(job.proof.utilityPid)
        clearTimeout(timer)
        phase = "open"
        ready.resolve()
      } else if (event.type === "data" && phase === "open" && event.seq === seq + 1) {
        seq = event.seq
        opts.data(event)
      } else if (
        event.type === "exit" &&
        phase === "open" &&
        event.seq === seq + 1 &&
        ack === seq
      ) {
        code = event.code
        phase = "draining"
        timer = setTimeout(timeout, 5000)
      } else {
        stop()
      }
    } catch (error) {
      stop(error)
    }
  }

  async function run() {
    try {
      const root = realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot")
      const system = join(root, "System32")
      expectedMarker = marker(lease.jobKey)
      child = utilityProcess.fork(join(__dirname, "pty.js"), [], {
        cwd: system,
        env: { SystemRoot: root, WINDIR: root, PATH: system },
        execArgv: [expectedMarker],
        stdio: "pipe",
      })
      child.on("error", stop)
      child.stdout?.on("error", stop).resume()
      child.stderr?.on("error", stop).resume()
      child.once("exit", (status) => {
        exited = true
        exit.resolve()
        observe(status === 0)
      })
      child.on("message", message)
      const pid = await hello.promise
      if (!pid || phase !== "binding") return
      check(pid)
      job = await bind(helper, lease.jobKey, pid)
      if (job.proof.utilityPid !== pid) return stop()
      // 닫기가 결합과 겹쳐도 소멸 확인에는 실제로 받은 증거가 필요하다.
      lease = leases.bind(lease, job.proof)
      job.ended.then((ok) => {
        empty = ok
        observe(ok)
      })
      if (phase !== "binding") return
      check(pid)
      const spec = await Promise.race([shell(lease.shellId, cwd), stopped.promise])
      if (!spec || phase !== "binding") return
      check(pid)
      phase = "starting"
      child.postMessage(workerCommand.parse({ type: "start", ...spec, cwd, cols, rows }))
      await stopped.promise
    } catch (error) {
      stop(error)
    }
  }

  async function dispose(): Promise<Result> {
    const result: Result = { clean: false, released: false }
    try {
      const cleared = empty || (job && (await job.close()))
      if (child && !exited) {
        if (!cleared) {
          if (child.pid) child.kill()
          else child.once("spawn", () => child?.kill())
        }
        timer = setTimeout(exit.resolve, 5000)
        await exit.promise
        clearTimeout(timer)
        if (!exited) {
          if (process.env.OMP_TERMINAL_OBSERVATION === "1") console.log("LEASE exit-timeout")
          return result
        }
      }
      const sample = process.env.OMP_TERMINAL_OBSERVATION === "1" ? [!!cleared] : []
      if (!(await released(helper, lease.jobKey, job?.proof, ...sample))) return result
      leases.clear(lease)
      result.released = true
      if (clean) {
        result.code = code
        result.clean = true
      }
    } catch {
      // 관찰·저장 실패는 해제 증거가 아니다. 보류된 소유 기록은 재확인에 사용한다.
    }
    return result
  }

  const ended = Promise.allSettled([ready.promise, run()]).then(dispose)
  return {
    ready: ready.promise,
    ended,
    send(command) {
      if (phase !== "open" || !child) throw new DesktopError("stale")
      const parsed = workerCommand.safeParse(command)
      if (!parsed.success || parsed.data.type === "start" || parsed.data.type === "close") {
        throw new DesktopError("invalid")
      }
      if (parsed.data.type === "ack") {
        if (parsed.data.seq <= ack || parsed.data.seq > seq) throw new DesktopError("stale")
        ack = parsed.data.seq
      }
      try {
        child.postMessage(parsed.data)
      } catch {
        stop()
        throw new DesktopError("io")
      }
    },
    close() {
      if (phase !== "draining") stop(new DesktopError("cancelled"))
      return ended
    },
  }
}
