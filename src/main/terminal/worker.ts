import type { IPty, IWindowsPtyForkOptions } from "node-pty"
import { z } from "zod"

const marker = z.string().regex(/^--omp-terminal-ready=[0-9a-f]{64}$/)
const size = { cols: z.int().min(1).max(500), rows: z.int().min(1).max(300) }
const seq = z.int().positive()
const chunk = 16 * 1024
const windowSize = 8
const backlog = chunk * windowSize
const value = z
  .string()
  .max(32767)
  .regex(/^[^\0]*$/)
const path = value.regex(/^[a-z]:\\[^:"<>|?*]*$/i)
const variable = z
  .string()
  .regex(/^(SystemRoot|PATH|NoDefaultCurrentDirectoryInExePath|PSModulePath|HISTFILE|INPUTRC)$/)

export const workerCommand = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("start"),
    file: path.regex(/\.exe$/i),
    args: z.array(value).max(32),
    env: z.record(variable, value).refine((env) => env.SystemRoot && env.PATH),
    cwd: path,
    ...size,
  }),
  z.strictObject({ type: z.literal("input"), text: z.string().min(1).max(65536) }),
  z.strictObject({ type: z.literal("resize"), ...size }),
  z.strictObject({ type: z.literal("ack"), seq }),
  z.strictObject({ type: z.literal("close") }),
])

export const workerEvent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready"), marker }),
  z.strictObject({ type: z.literal("open") }),
  z.strictObject({
    type: z.literal("data"),
    seq,
    text: z.string().max(chunk),
    delivery: z.enum(["ok", "lost"]),
  }),
  z.strictObject({ type: z.literal("exit"), seq, code: z.int() }),
  z.strictObject({ type: z.literal("error") }),
])

export type WorkerCommand = z.infer<typeof workerCommand>
export type WorkerEvent = z.infer<typeof workerEvent>

type Port = NodeJS.EventEmitter & { postMessage(event: WorkerEvent): void }
type Terminal = Pick<IPty, "write" | "resize" | "pause" | "resume" | "onData" | "onExit">

export function serve(
  port: Port,
  argv: string[],
  spawn: (file: string, args: string[], options: IWindowsPtyForkOptions) => Terminal,
  exit: (code: number) => void,
) {
  let terminal: Terminal | undefined
  let stopped = false
  let deadline = setTimeout(fail, 15000)
  let sent = 0
  let ack = 0
  let pending = ""
  let lost = false
  let pause: NodeJS.Timeout | undefined
  let code: number | undefined
  function stop(code: number) {
    if (stopped) return
    stopped = true
    clearTimeout(deadline)
    clearTimeout(pause)
    exit(code)
  }
  function send(event: WorkerEvent) {
    if (stopped) return
    try {
      port.postMessage(event)
    } catch {
      stop(1)
    }
  }
  function fail() {
    send({ type: "error" })
    stop(1)
  }

  const markers = argv.filter((arg) => arg.startsWith("--omp-terminal-ready="))
  const ready = marker.safeParse(markers[0])
  if (!ready.success || markers.length !== 1) return fail()
  port.once("close", () => stop(1))
  port.on("message", ({ data }: { data: unknown }) => {
    if (stopped) return
    const parsed = workerCommand.safeParse(data)
    if (!parsed.success) return fail()
    try {
      handle(parsed.data)
    } catch {
      fail()
    }
  })
  send({ type: "ready", marker: ready.data })

  function handle(command: WorkerCommand) {
    if (command.type === "close") return stop(0)
    if (command.type === "start" && !terminal) {
      clearTimeout(deadline)
      const { file, args, env, cwd, cols, rows } = command
      terminal = spawn(file, args, { env, cwd, cols, rows, useConpty: true })
      terminal.onData((text) => {
        if (stopped || code !== undefined) return
        if (pending && text.length >= backlog) {
          pending = ""
          lost = true
        }
        pending += text
        pump()
        if (pending.length > backlog) {
          // 거대한 원본의 backing store를 붙잡지 않고 마지막 부분만 보관한다.
          const first = pending.charCodeAt(pending.length - backlog)
          const skip = first >= 0xdc00 && first <= 0xdfff ? 1 : 0
          pending = pending.slice(-backlog + skip)
          if (text.length > backlog * 2) {
            pending = Buffer.from(pending, "utf16le").toString("utf16le")
          }
          lost = true
        }
      })
      terminal.onExit(({ exitCode }) => {
        if (stopped) return
        if (!Number.isSafeInteger(exitCode)) return fail()
        code = exitCode
        clearTimeout(pause)
        deadline = setTimeout(fail, 15000)
        pump()
      })
      send({ type: "open" })
    } else if (command.type === "input" && terminal) {
      if (code === undefined) terminal.write(command.text)
    } else if (command.type === "resize" && terminal) {
      if (code === undefined) terminal.resize(command.cols, command.rows)
    } else if (command.type === "ack" && command.seq > ack && command.seq <= sent) {
      ack = command.seq
      pump()
    } else {
      fail()
    }
  }

  function pump() {
    if (!terminal) return
    while (!stopped && pending && sent - ack < windowSize) {
      let end = chunk
      const next = pending.charCodeAt(end)
      if (next >= 0xdc00 && next <= 0xdfff) end--
      const text = pending.slice(0, end)
      pending = pending.slice(end)
      send({ type: "data", seq: ++sent, text, delivery: lost ? "lost" : "ok" })
      lost = false
    }
    if (stopped) return
    if (code !== undefined) {
      if (sent === ack) {
        send({ type: "exit", seq: sent + 1, code })
        stop(0)
      }
    } else if (sent - ack === windowSize && !pause) {
      // node-pty는 프로세스 종료 후 1초 동안 읽지 않으면 출력 소켓을 파기한다.
      terminal.pause()
      pause = setTimeout(resume, 250)
    } else if (sent - ack < windowSize && pause) {
      resume()
    }
  }

  function resume() {
    clearTimeout(pause)
    pause = undefined
    terminal?.resume()
  }
}
