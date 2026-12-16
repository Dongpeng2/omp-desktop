import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, onTestFinished, test } from "vitest"
import type { Helper } from "./mutation"

// setup이 첫 await 전에 DB 정리를 등록한다. 역순 정리에서 진행 중인 작업부터 기다린다.
export function testMutation(
  name: string,
  timeout: number | undefined,
  run: (signal: AbortSignal) => Promise<void>,
) {
  test(name, { timeout }, ({ signal }) => {
    const work = run(signal)
    onTestFinished(async () => {
      await Promise.allSettled([work])
    })
    return work
  })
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
afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true, maxRetries: 5 })
})
