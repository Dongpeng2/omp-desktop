import { type ChildProcessByStdio, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"
import type { Readable, Writable } from "node:stream"
import type { ErrorCode } from "../../shared/ipc"
import type { ApprovalMode } from "../../shared/runtime"
import { type Frame, Frames, maxFrameBytes, maxReassembledFrameBytes } from "./frames"

export type { Frame }

type Child = ChildProcessByStdio<Writable, Readable, null>
type Options = {
  args?: string[]
  env?: NodeJS.ProcessEnv
  onExit?: (clean: boolean) => void
  timeoutMs?: number
}

export class RpcError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code)
  }
}

export class Rpc {
  private readonly frames: Frames
  private readonly ready = Promise.withResolvers<void>()
  private readonly exited = Promise.withResolvers<boolean>()
  private readonly pending = new Map<
    string,
    {
      command: string
      timer: NodeJS.Timeout
      resolve: (data: unknown) => void
      reject: (error: RpcError) => void
    }
  >()
  private readonly timeoutMs: number
  private readonly startup: NodeJS.Timeout
  private started = false
  private negotiation?: string
  private closing = false
  private failure?: RpcError

  static async start(
    exe: string,
    cwd: string,
    mode: ApprovalMode,
    onEvent: (frame: Frame) => void,
    options: Options = {},
  ) {
    if (!isAbsolute(exe) || !isAbsolute(cwd)) throw new RpcError("invalid")
    let child: Child
    try {
      child = spawn(exe, ["--mode", "rpc-ui", "--approval-mode", mode, ...(options.args ?? [])], {
        cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
      })
    } catch {
      throw new RpcError("io")
    }
    return Rpc.connect(child, onEvent, options)
  }

  static async connect(child: Child, onEvent: (frame: Frame) => void, options: Options = {}) {
    const rpc = new Rpc(child, onEvent, options)
    await rpc.ready.promise
    if (rpc.failure) {
      await rpc.exited.promise
      throw rpc.failure
    }
    return rpc
  }

  private constructor(
    private readonly child: Child,
    private readonly onEvent: (frame: Frame) => void,
    options: Options,
  ) {
    this.timeoutMs = options.timeoutMs ?? 30_000
    const expire = () => this.fail("timeout")
    const disconnect = () => this.fail("disconnected")
    this.startup = setTimeout(expire, this.timeoutMs)
    this.frames = new Frames((frame) => this.receive(frame), expire, this.timeoutMs)
    child.on("error", disconnect)
    child.stdin.on("error", disconnect)
    child.stdout.on("error", disconnect)
    child.stdin.once("close", () => {
      if (!this.closing) disconnect()
    })
    child.stdout.once("close", () => {
      if (!child.stdout.readableEnded) disconnect()
    })
    child.stdout.on("data", (bytes: Buffer) => {
      if (this.failure) return
      try {
        this.frames.push(bytes)
      } catch {
        this.fail(this.started ? "disconnected" : "unsupported")
      }
    })
    child.stdout.once("end", () => {
      if (!this.closing || this.pending.size) disconnect()
    })
    child.once("close", (code) => {
      try {
        this.frames.end()
      } catch {
        disconnect()
      }
      if (
        !this.closing ||
        code !== 0 ||
        !child.stdout.readableEnded ||
        !child.stdin.writableFinished
      )
        disconnect()
      const clean = !this.failure
      this.exited.resolve(clean)
      options.onExit?.(clean)
    })
  }

  get disconnected() {
    return !!this.failure || this.closing
  }

  get protocol() {
    return this.frames.protocol
  }

  get pid() {
    const pid = this.child.pid
    if (pid === undefined) throw new RpcError("disconnected")
    return pid
  }

  private receive(frame: Frame) {
    if (frame.type === "ready") {
      const versions = frame.supportedProtocolVersions
      if (
        this.started ||
        this.negotiation ||
        frame.protocolVersion !== 1 ||
        frame.maxFrameBytes !== maxFrameBytes ||
        !Array.isArray(versions) ||
        !versions.includes(1) ||
        !versions.every(Number.isSafeInteger)
      )
        throw new RpcError("unsupported")
      if (versions.includes(2)) {
        if (frame.maxReassembledFrameBytes !== maxReassembledFrameBytes)
          throw new RpcError("unsupported")
        this.negotiation = randomUUID()
        this.child.stdin.write(
          this.encode({ type: "negotiate_protocol", id: this.negotiation, protocolVersion: 2 }),
        )
        return
      }
    } else if (!this.started && frame.type === "response") {
      const { data } = frame
      if (
        !this.negotiation ||
        frame.id !== this.negotiation ||
        frame.command !== "negotiate_protocol" ||
        frame.success !== true ||
        !data ||
        typeof data !== "object" ||
        !("protocolVersion" in data) ||
        data.protocolVersion !== 2
      )
        throw new RpcError("unsupported")
      // 같은 읽기 버퍼 바로 다음 줄부터 v2 청크가 올 수 있다.
      this.frames.protocol = 2
    } else {
      // OMP는 시작 실패 시 ready 대신 notice를 보낼 수 있다.
      if (!this.started && !this.negotiation && frame.type !== "notice")
        throw new RpcError("unsupported")
      this.deliver(frame)
      return
    }
    this.started = true
    clearTimeout(this.startup)
    this.ready.resolve()
  }

  private deliver(frame: Frame) {
    if (frame.type !== "response") {
      this.onEvent(frame)
      return
    }
    const { id, command, success, data } = frame
    if (typeof id !== "string") throw new RpcError("disconnected")
    const request = this.pending.get(id)
    if (
      !request ||
      request.command !== command ||
      typeof success !== "boolean" ||
      (!success && typeof frame.error !== "string")
    )
      throw new RpcError("disconnected")
    this.pending.delete(id)
    clearTimeout(request.timer)
    if (success) request.resolve(data)
    else
      request.reject(
        new RpcError(
          frame.code === "session_busy" ? "busy" : frame.code === "stale_cursor" ? "stale" : "io",
        ),
      )
  }

  private encode(frame: Frame) {
    if (this.disconnected) throw new RpcError("disconnected")
    let line: string
    try {
      line = `${JSON.stringify(frame)}\n`
    } catch {
      throw new RpcError("invalid")
    }
    const size = Buffer.byteLength(line)
    if (size > (this.protocol === 2 ? maxReassembledFrameBytes : maxFrameBytes))
      throw new RpcError("invalid")
    // stdin의 Writable이 프레임 단위 쓰기를 순서대로 처리한다. 대기 중인 바이트도 제한한다.
    if (this.child.stdin.writableLength + size > maxReassembledFrameBytes)
      throw new RpcError("busy")
    return line
  }

  async request(
    type: string,
    fields?: Record<string, unknown>,
    id: string = randomUUID(),
  ): Promise<unknown> {
    if (!id || this.pending.has(id)) throw new RpcError("invalid")
    const line = this.encode({ ...fields, type, id })
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    const timer = setTimeout(() => this.fail("timeout"), this.timeoutMs)
    this.pending.set(id, { command: type, timer, resolve, reject })
    this.child.stdin.write(line)
    return promise
  }

  async notify(fields: Frame): Promise<void> {
    if (fields.type !== "extension_ui_response" || typeof fields.id !== "string" || !fields.id)
      throw new RpcError("invalid")
    return this.writeReply(fields)
  }

  async hostResult(id: string, text: string, isError: boolean): Promise<void> {
    if (
      !id ||
      id.length > 256 ||
      /[\s\p{C}\p{Default_Ignorable_Code_Point}]/u.test(id) ||
      !text.isWellFormed() ||
      Buffer.byteLength(text) > 256 * 1024
    )
      throw new RpcError("invalid")
    return this.writeReply({
      type: "host_tool_result",
      id,
      result: { content: [{ type: "text", text }] },
      isError,
    })
  }

  private writeReply(fields: Frame): Promise<void> {
    const line = this.encode(fields)
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const timer = setTimeout(() => this.fail("timeout"), this.timeoutMs)
    this.child.stdin.write(line, (error) => {
      clearTimeout(timer)
      if (error || this.failure) reject(this.failure ?? new RpcError("disconnected"))
      else resolve()
    })
    return promise
  }

  private fail(code: ErrorCode) {
    if (this.failure) return
    this.failure = new RpcError(code)
    clearTimeout(this.startup)
    this.ready.resolve()
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer)
      reject(this.failure)
    }
    this.pending.clear()
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    if (this.child.pid && this.child.exitCode === null && !this.child.signalCode) this.child.kill()
  }

  async close(): Promise<void> {
    if (!this.closing && !this.failure) {
      this.closing = true
      this.child.stdin.end()
    }
    const { promise, reject } = Promise.withResolvers<never>()
    const timer = setTimeout(() => reject(new RpcError("timeout")), this.timeoutMs)
    try {
      if (!(await Promise.race([this.exited.promise, promise]))) throw this.failure
    } finally {
      clearTimeout(timer)
    }
  }

  async terminate(): Promise<void> {
    this.fail("disconnected")
    await this.exited.promise
  }
}
