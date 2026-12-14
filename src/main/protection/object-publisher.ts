import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { DesktopError } from "../ipc"
import { type Helper, startHelper } from "./mutation"

// One command at a time. No file or directory handle is held between operations.
class Batch {
  private child: ChildProcessWithoutNullStreams
  private verify: () => void
  private pending?: ReturnType<typeof Promise.withResolvers<string>>
  private line = ""
  private timer: NodeJS.Timeout | undefined
  private closed = false
  private readonly until = performance.now() + 40000

  constructor(helper: Helper, parent: string) {
    const { child, verifyStarted } = startHelper(helper, parent)
    this.child = child
    this.verify = verifyStarted
    const fail = () => this.close()
    child.on("error", fail)
    child.on("close", fail)
    for (const pipe of [child.stdin, child.stderr, child.stdout]) pipe.on("error", fail)
    child.stderr.on("data", fail)
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.closed) return
      const pending = this.pending
      if (!pending || this.line.length + chunk.length > 43) return fail()
      this.line += chunk.toString("latin1")
      const lf = this.line.indexOf("\n")
      if (lf < 0) return
      if (lf !== this.line.length - 1) return fail()
      this.pending = undefined
      const reply = this.line.slice(0, lf)
      this.line = ""
      const err = /^ERROR (unsupported|invalid|io|denied|conflict)$/.exec(reply)
      if (err) pending.reject(new DesktopError(err[1] as DesktopError["code"]))
      else pending.resolve(reply)
    })
  }
  get usable() {
    return !this.closed && performance.now() < this.until
  }
  private exchange(line: string) {
    if (this.closed || this.pending) throw new DesktopError("io")
    this.verify()
    const reply = Promise.withResolvers<string>()
    this.pending = reply
    this.child.stdin.write(`${line}\n`)
    return reply.promise
  }
  async publish(line: string, guard: () => void) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.close(), 30000)
    try {
      guard()
      if ((await this.exchange(line)) !== "READY") throw new DesktopError("io")
      guard()
      const published = /^PUBLISHED (\d{1,10}:[1-9]\d{0,19})$/.exec(await this.exchange("GO"))?.[1]
      if (!published || (await this.exchange("GO")) !== "OK") throw new DesktopError("io")
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.finish(), 200)
      return published
    } catch (error) {
      this.close()
      throw error
    }
  }
  finish() {
    if (this.closed) return
    clearTimeout(this.timer)
    this.closed = true
    this.child.stdin.end("QUIT\n")
    this.timer = setTimeout(() => this.close(), 1500)
  }
  private close() {
    clearTimeout(this.timer)
    this.closed = true
    this.pending?.reject(new DesktopError("io"))
    this.pending = undefined
    if (this.child.pid && this.child.exitCode === null && !this.child.signalCode) this.child.kill()
  }
}

export class ObjectPublisher {
  private batch?: Batch
  private tail = Promise.resolve()
  constructor(
    private readonly helper: Helper,
    private readonly parent: string,
  ) {}
  publish(line: string, guard: () => void): Promise<string> {
    const run = this.tail.then(() => {
      if (!this.batch?.usable) {
        this.batch?.finish()
        this.batch = new Batch(this.helper, this.parent)
      }
      return this.batch.publish(line, guard)
    })
    this.tail = run.then(
      () => {},
      () => {},
    )
    return run
  }
}
