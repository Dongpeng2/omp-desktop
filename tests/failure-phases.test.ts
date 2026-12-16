import { expect, test, vi } from "vitest"
import { failurePhases } from "./fixtures/failure-phases"

test("실패한 작업의 구간만 기록하고 정리 대기를 제외하며 최초 오류를 보존한다", async () => {
  let time = 0
  using log = vi.spyOn(console, "error").mockImplementation(() => {})
  using _clock = vi.spyOn(performance, "now").mockImplementation(() => time)
  const ok = failurePhases("prepare")
  time = 5
  ok.finish()
  expect(log).not.toHaveBeenCalled()

  const completed = failurePhases("prepare")
  time += 4800
  completed.next("verify-original")
  time += 405
  completed.finish()
  time += 1100
  completed.report()
  expect(log).toHaveBeenLastCalledWith("[phase] prepare=4800ms verify-original=405ms")

  const controller = new AbortController()
  const pending = failurePhases("prepare", controller.signal)
  time += 35
  pending.next("checkpoint")
  time += 4965
  controller.abort()
  await Promise.resolve().then(() => {
    time += 197
    pending.next("lookup")
    pending.finish()
  })
  pending.report()
  expect(log).toHaveBeenLastCalledWith("[phase] prepare=35ms checkpoint=4965ms")
  expect(log).toHaveBeenCalledTimes(2)

  log.mockImplementation(() => {
    throw Error("sink unavailable")
  })
  const original = Error("build failed")
  const failed = failurePhases("build")
  const result = Promise.reject(original).catch((error) => {
    failed.report()
    throw error
  })
  await expect(result).rejects.toBe(original)
})
