import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { linkSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest"
import { bind, type Helper, marker, released } from "./guardian"

describe.runIf(process.platform === "win32" && process.arch === "x64")("터미널 소유 확인", () => {
  let root: string
  let helper: Helper
  let env: NodeJS.ProcessEnv

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "탭 소유-")))
    env = { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root }
    const output = join(root, "native")
    helper = {
      path: join(output, "terminal-job.exe"),
      sha256: execFileSync(process.execPath, [resolve("scripts/build-terminal-job.mjs"), output], {
        cwd: root,
        env,
        windowsHide: true,
        encoding: "utf8",
      }),
    }
  })

  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))

  function image(path: string) {
    const { dev, ino } = statSync(path, { bigint: true })
    return `${dev}:${ino}`
  }

  async function waiting() {
    const key = randomBytes(32).toString("hex")
    const script = `process.stdin.resume(); console.log('READY')`
    const child = spawn(process.execPath, ["-e", script, "--", marker(key)], {
      cwd: root,
      env,
      windowsHide: true,
    })
    const closed = once(child, "close")
    onTestFinished(async () => {
      child.kill()
      await closed
    })
    expect((await once(child.stdout, "data"))[0].toString().trim()).toBe("READY")
    return { key, child, closed, pid: Number(child.pid) }
  }

  test("Job이나 동일 프로세스가 생존하면 보류하고 대기 자식이 끝나면 다시 확인한다", async () => {
    const { key, child, closed, pid } = await waiting()
    const job = await bind(helper, key, pid)
    expect(await released(helper, key)).toBe(false)
    expect(await released(helper, randomBytes(32).toString("hex"), job.proof)).toBe(false)
    child.stdin.end()
    expect((await closed)[0]).toBe(0)
    expect(await job.ended).toBe(true)
    expect(await released(helper, key, job.proof)).toBe(true)
    expect(await released(helper, key)).toBe(true)
  })

  test("손상된 소유 증거로는 이미 닫은 Job도 해제하지 않는다", async () => {
    const { key, pid } = await waiting()
    const { proof, close } = await bind(helper, key, pid)
    expect(await close()).toBe(true)
    for (const changed of [
      { utilityTime: "18446744073709551616" },
      { helperTime: "1" },
      { helperImage: proof.utilityImage },
      { utilityImage: "0:0" },
      { helperImage: "4294967296:1" },
      { helperPid: pid },
    ]) {
      expect(await released(helper, key, { ...proof, ...changed })).toBe(false)
    }
  })

  test("해시·대기 표식 불일치나 부수 파일·하드 링크가 있으면 실행을 거부한다", async () => {
    const { key, child, closed, pid } = await waiting()
    const sidecar = `${helper.path}.config`
    const link = join(root, "other.exe")
    try {
      const mismatch = { ...helper, sha256: "0".repeat(64) }
      await expect(bind(mismatch, key, pid)).rejects.toThrow()
      expect(await released(mismatch, key)).toBe(false)
      await expect(bind(helper, randomBytes(32).toString("hex"), pid)).rejects.toThrow()
      writeFileSync(sidecar, "")
      await expect(bind(helper, key, pid)).rejects.toThrow()
      rmSync(sidecar)
      linkSync(helper.path, link)
      expect(await released(helper, key)).toBe(false)
      child.stdin.end()
      expect((await closed)[0]).toBe(0)
    } finally {
      rmSync(link, { force: true })
      rmSync(sidecar, { force: true })
    }
  })

  test("회수 응답 전에 닫기 제한 시간이 지나면 성공 처리하지 않고 따로 재확인한다", async () => {
    const { key, closed, pid } = await waiting()
    const job = await bind(helper, key, pid)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const closing = job.close()
      vi.advanceTimersByTime(5000)
      expect(await closing).toBe(false)
      expect(await job.ended).toBe(false)
    } finally {
      vi.useRealTimers()
    }
    await closed
    expect(await released(helper, key, job.proof)).toBe(true)
  })

  test("실제 대기 자식과 도우미의 증거를 받고 중복 닫기에도 회수를 확인한다", async () => {
    const { key, closed, pid } = await waiting()
    const job = await bind(helper, key, pid)
    expect(job.proof).toEqual({
      utilityPid: pid,
      utilityImage: image(process.execPath),
      utilityTime: expect.stringMatching(/^[1-9]\d+$/),
      helperPid: expect.any(Number),
      helperImage: image(helper.path),
      helperTime: expect.stringMatching(/^[1-9]\d+$/),
    })
    expect(await Promise.all([job.close(), job.close(), job.ended])).toEqual([true, true, true])
    expect((await closed)[0]).toBe(1)
  })
})
