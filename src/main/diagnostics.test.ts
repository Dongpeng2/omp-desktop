import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { Diagnostics } from "./diagnostics"

function userData() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-diagnostics-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const desktop = "1.0.0-beta.1"
const runtime = { version: "19.6.0", protocol: 2, state: "ready" } as const

test.runIf(process.platform === "win32")(
  "R15-AC4 소유 프로세스의 CPU 비율과 메모리 바이트를 측정한다",
  async () => {
    const dir = userData()
    const child = spawn(
      process.execPath,
      ["-e", "const end = Date.now()+10000; while (Date.now()<end) {}"],
      {
        cwd: dir,
        env: {},
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      },
    )
    await once(child, "spawn")
    try {
      const pid = child.pid as number
      const report = await new Diagnostics(dir).report(desktop, runtime, [pid])
      expect(report).toEqual({
        desktop,
        omp: "19.6.0",
        protocol: 2,
        state: "ready",
        errors: [],
        processes: [{ pid, cpu: expect.any(Number), memoryBytes: expect.any(Number) }],
      })
      const [sample] = report.processes
      expect(sample?.cpu).toBeGreaterThan(0)
      expect(sample?.cpu).toBeLessThanOrEqual(100)
      expect(sample?.memoryBytes).toBeGreaterThan(1024 * 1024)
    } finally {
      if (child.kill()) await once(child, "exit")
    }
  },
)

test("R15-AC4/5 조회가 불가능하거나 위조된 버전·통계는 생략하고 연결 끊김은 유지한다", async () => {
  vi.stubEnv("SystemRoot", undefined)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const disconnected = {
    state: "disconnected",
    version: "19.6.0\\private",
    protocol: 0,
    message: "private",
    processes: [{ pid: 1, memoryBytes: 0 }],
  } as const
  const report = await new Diagnostics(userData()).report(desktop, disconnected, [
    process.pid,
    process.pid,
    0,
    -1,
    Number.NaN,
    "private" as unknown as number,
  ])
  expect(report).toEqual({
    desktop,
    state: "disconnected",
    processes: [{ pid: process.pid }],
    errors: [],
  })
})

test("R15-AC3/5 재시작 뒤 최신 오류 20건의 영역·코드·시각만 로컬과 보고서에 남긴다", async () => {
  const dir = userData()
  const diagnostics = new Diagnostics(dir)
  const before = Date.now()
  diagnostics.record("timeout", "runtime")
  for (let i = 0; i < 19; i++) diagnostics.record("denied", "project")
  diagnostics.record("disconnected", "chat")
  diagnostics.record("private" as never, "settings")
  diagnostics.record("io", "private" as never)
  const disk = JSON.parse(readFileSync(join(dir, "diagnostics.json"), "utf8"))
  const { errors } = await new Diagnostics(dir).report(desktop, runtime, [])
  expect(errors).toEqual([
    { area: "chat", code: "disconnected", at: expect.any(Number) },
    ...Array(19).fill({ area: "project", code: "denied", at: expect.any(Number) }),
  ])
  expect(errors.every(({ at }) => at >= before && at <= Date.now())).toBe(true)
  expect(disk).toEqual(errors)
})

test.each([
  ["추가 원문", { message: "private" }],
  ["임의 영역", { area: "private" }],
  ["임의 코드", { code: "private" }],
  ["표시할 수 없는 시각", { at: Number.MAX_SAFE_INTEGER }],
])("R15-AC5 로컬 오류 기록에 %s 주입 시 보고서에서 제외하고 원본을 보존한다", async (_, forged) => {
  const dir = userData()
  const file = join(dir, "diagnostics.json")
  const original = JSON.stringify([{ at: Date.now(), code: "timeout", area: "runtime", ...forged }])
  writeFileSync(file, original)
  const diagnostics = new Diagnostics(dir)
  diagnostics.record("disconnected", "chat")
  const { errors } = await diagnostics.report(desktop, runtime, [])
  expect(errors).toEqual([
    { at: expect.any(Number), code: "disconnected", area: "chat" },
    { at: expect.any(Number), code: "io", area: "storage" },
  ])
  expect(readFileSync(file, "utf8")).toBe(original)
})

test("R15-AC5 사용 중 바뀐 파일은 덮어쓰지 않고 기록 실패도 원문 없이 표시한다", async () => {
  const dir = userData()
  const file = join(dir, "diagnostics.json")
  const diagnostics = new Diagnostics(dir)
  diagnostics.record("timeout", "runtime")
  writeFileSync(file, "private")
  diagnostics.record("denied", "project")
  const { errors } = await diagnostics.report(desktop, runtime, [])
  expect(errors).toEqual([
    { at: expect.any(Number), code: "io", area: "storage" },
    { at: expect.any(Number), code: "denied", area: "project" },
    { at: expect.any(Number), code: "timeout", area: "runtime" },
  ])
  expect(readFileSync(file, "utf8")).toBe("private")
})
