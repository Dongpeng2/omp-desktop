import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { TestRunner } from "vitest"

// DB가 열리기 전까지만 준비로 센다. 본문 중간 응답은 실행 기한을 갱신하지 않는다.
export async function startWriter(cwd: string, program: string, arg: string, bodyMs: number) {
  const test = TestRunner.getCurrentTest()
  if (!test) throw new Error("시험 밖의 작성자 실행")
  const { signal, onTestFailed, onTestFinished } = test.context
  signal.throwIfAborted()
  const started = performance.now()
  const parent = spawn(process.execPath, ["--input-type=module", "-e", program, arg], {
    cwd,
    env: { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd },
    windowsHide: true,
  })
  let stage = "준비"
  let deadline = started + 8000
  let guard = AbortSignal.timeout(8000)
  let closedAt = 0
  let expired = false
  let childError: Error | undefined
  function stop() {
    // 종료 신호가 실패해도 입력을 기다리며 남지 않는다.
    parent.stdin.destroy()
    parent.kill()
  }
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    parent.once("close", (code, reason) => {
      closedAt = performance.now()
      expired = guard.aborted || closedAt >= deadline
      guard.removeEventListener("abort", stop)
      signal.removeEventListener("abort", stop)
      resolve([code, reason])
    })
  })
  parent.on("error", (error) => {
    childError ??= error
  })
  parent.stdin.on("error", (error) => {
    childError ??= error
  })
  guard.addEventListener("abort", stop, { once: true })
  signal.addEventListener("abort", stop, { once: true })
  onTestFinished(async () => {
    if (!closedAt) stop()
    await closed
  }, 35_000)
  onTestFailed(() => {
    const end = closedAt || performance.now()
    console.error(
      "[writer]",
      stage,
      Math.round(end - started),
      expired || end >= deadline ? "expired" : "within",
      parent.exitCode,
      parent.signalCode,
    )
  })
  async function finish(lastObservation = 0) {
    if (!closedAt && parent.exitCode === null && !parent.signalCode) stop()
    await closed
    // 감시 만료로 발생한 SIGTERM은 의도한 중단의 증거가 아니다.
    if (expired || lastObservation >= deadline) throw new Error(`작성자 ${stage} 기한 초과`)
    if (childError) throw childError
  }
  const lines = createInterface({ input: parent.stdout })[Symbol.asyncIterator]()
  try {
    const boot = await lines.next()
    signal.throwIfAborted()
    if (guard.aborted || performance.now() >= deadline) throw new Error("작성자 준비 기한 초과")
    if (boot.value !== "BOOT" || closedAt) throw new Error("작성자 준비 신호 없음")
    guard.removeEventListener("abort", stop)
    stage = "본문"
    deadline = performance.now() + bodyMs
    guard = AbortSignal.timeout(bodyMs)
    guard.addEventListener("abort", stop, { once: true })
    parent.stdin.write("START\n")
    return { parent, closed, lines, finish }
  } catch (error) {
    await finish()
    throw error
  }
}
