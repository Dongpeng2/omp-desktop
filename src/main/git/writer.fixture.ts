import { AsyncLocalStorage } from "node:async_hooks"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { aroundEach, type TestContext } from "vitest"

type WriterScope = Pick<TestContext, "signal" | "onTestFailed" | "onTestFinished"> & {
  expires: number
}
const scope = new AsyncLocalStorage<WriterScope>()
const closing = new Set<Promise<unknown>>()

// 동기 재판독이 길어지면 기한이 지난 뒤에야 원래 시험의 취소가 전달된다.
aroundEach((run, context) => {
  const { task, signal, onTestFailed, onTestFinished } = context
  const expires = task.timeout > 0 ? performance.now() + task.timeout : Infinity
  return scope.run({ signal, onTestFailed, onTestFinished, expires }, run)
})

export async function waitForWriters() {
  await Promise.all(closing)
}

// DB가 열리기 전까지만 준비로 센다. 본문 중간 응답은 실행 기한을 갱신하지 않는다.
export async function startWriter(cwd: string, program: string, arg: string, bodyMs: number) {
  const context = scope.getStore()
  if (!context) throw new Error("시험 밖의 작성자 실행")
  const { signal, onTestFailed, onTestFinished, expires } = context
  function activeTime() {
    signal.throwIfAborted()
    const now = performance.now()
    if (now >= expires) throw new Error("작성자 바깥 기한 초과")
    return now
  }
  const started = activeTime()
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
      closing.delete(closed)
      closedAt = performance.now()
      expired = guard.aborted || closedAt >= deadline
      guard.removeEventListener("abort", stop)
      signal.removeEventListener("abort", stop)
      resolve([code, reason])
    })
  })
  closing.add(closed)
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
    if (activeTime() >= deadline || guard.aborted) throw new Error("작성자 준비 기한 초과")
    if (boot.value !== "BOOT" || closedAt) throw new Error("작성자 준비 신호 없음")
    guard.removeEventListener("abort", stop)
    stage = "본문"
    deadline = performance.now() + bodyMs
    guard = AbortSignal.timeout(bodyMs)
    guard.addEventListener("abort", stop, { once: true })
    activeTime()
    parent.stdin.write("START\n")
    return { parent, closed, lines, finish }
  } catch (error) {
    await finish()
    throw error
  }
}
