import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, onTestFailed, onTestFinished, test } from "vitest"
import { failurePhases } from "../../../tests/fixtures/failure-phases"
import type { Helper } from "./mutation"

export type Defer = (cleanup: () => void) => void
const finishing = new Set<Promise<void>>()
const windowsCI = process.platform === "win32" && process.env.GITHUB_ACTIONS === "true"

// Vitest는 종료 훅도 만료시킨다. 그 뒤에도 진행 중인 작업의 공용 폴더를 지우지 않는다.
export function afterMutations(cleanup: () => void | Promise<void>) {
  afterAll(async () => {
    await Promise.allSettled(finishing)
    await cleanup()
  })
}

export function testMutation(
  name: string,
  timeout: number | undefined,
  run: (signal: AbortSignal, defer: Defer) => Promise<void>,
) {
  // 로컬 10초 지정 사례는 Windows CI에서만 워크플로의 기본 기한을 쓴다.
  test(name, { timeout: windowsCI && timeout === 10_000 ? undefined : timeout }, ({ signal }) =>
    mutationWork((defer) => run(signal, defer)),
  )
}

type RecoveryPhases = ReturnType<typeof failurePhases>

export function testPreparedRecovery<T>(
  name: string,
  prepare: (defer: Defer, time: RecoveryPhases) => Promise<T>,
  verify: (sample: T, time: RecoveryPhases) => Promise<void>,
  timeout?: number,
) {
  const prepareMs = 30_000
  const verifyMs = timeout ?? 20_000
  test(name, { timeout: windowsCI ? prepareMs + verifyMs : timeout }, ({ signal }) => {
    const time = failurePhases("prepare", signal)
    onTestFailed(time.report)
    const expired = windowsCI ? Promise.withResolvers<never>() : undefined
    async function within<V>(ms: number, name: string, run: () => Promise<V>) {
      if (!expired) return run()
      const deadline = performance.now() + ms
      const timer = AbortSignal.timeout(ms)
      const fail = () => {
        time.finish()
        expired.reject(new Error(name))
      }
      timer.addEventListener("abort", fail, { once: true })
      try {
        const value = await run()
        if (timer.aborted || performance.now() >= deadline) throw new Error(name)
        return value
      } finally {
        timer.removeEventListener("abort", fail)
      }
    }
    const work = mutationWork(async (defer) => {
      try {
        const sample = await within(prepareMs, "복구 준비 기한 초과", () => prepare(defer, time))
        signal.throwIfAborted()
        await within(verifyMs, "복구 검증 기한 초과", () => verify(sample, time))
      } finally {
        time.finish()
      }
    })
    return expired ? Promise.race([work, expired.promise]) : work
  })
}
// 기한 판정과 실제 작업 종료가 달라도 DB는 실제 작업에 귀속된다.
export function mutationWork(run: (defer: Defer) => Promise<void>) {
  const resources = new DisposableStack()
  let work: Promise<void>
  onTestFinished(async () => {
    const cleanup = Promise.allSettled([work]).then(() => resources.dispose())
    finishing.add(cleanup)
    try {
      await cleanup
    } finally {
      finishing.delete(cleanup)
    }
  }, 35_000)
  work = run(resources.defer.bind(resources))
  return work
}

let base: string
export let objectHelper: Helper
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-protection-"))
  const bin = join(base, "helper")
  const sha256 = execFileSync(process.execPath, ["scripts/build-mutation.mjs", bin], {
    encoding: "utf8",
    windowsHide: true,
  }).trim()
  objectHelper = { path: join(bin, "mutation.exe"), sha256 }
})
afterMutations(async () => {
  if (base) await rm(base, { recursive: true, force: true, maxRetries: 5 })
})
