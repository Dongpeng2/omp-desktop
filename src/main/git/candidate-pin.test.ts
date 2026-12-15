import type * as childProcess from "node:child_process"
import type * as fs from "node:fs"
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { candidate } from "./candidate-oracle.fixture"
import { gitCommand } from "./command"

const pin = vi.hoisted(() => ({
  path: process.env.OMP_TEST_GIT ?? String.raw`C:\Program Files\Git\mingw64\bin\git.exe`,
  fault: "",
  injected: false,
  controller: new AbortController(),
  creates: vi.fn(),
  blocked: vi.fn(() => {
    throw new Error("unexpected process")
  }),
}))

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>()
  return {
    ...actual,
    execFile: pin.blocked,
    spawn(file: string, args: string[], options: childProcess.SpawnOptions) {
      // 두 번째 명령 직전의 변경 시험만 검증을 통과한 첫 hash-object를 허용한다.
      if (pin.fault === "stamp" && file === pin.path && args.includes("hash-object")) {
        pin.fault = "changed"
        return actual.spawn(file, args, options)
      }
      return pin.blocked()
    },
  }
})

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  return {
    ...actual,
    readdirSync(...args: Parameters<typeof fs.readdirSync>) {
      const path = String(args[0])
      if (!pin.injected && pin.fault === "admin" && basename(path).startsWith("candidate-")) {
        const admin = join(path, "admin")
        actual.renameSync(admin, join(dirname(path), "moved"))
        actual.mkdirSync(admin)
        pin.injected = true
      }
      if (!pin.injected && pin.fault === "replace" && basename(path) === "admin") {
        const config = join(path, "config")
        if (actual.existsSync(config)) {
          const moved = join(dirname(dirname(path)), "moved")
          actual.renameSync(config, moved)
          actual.copyFileSync(moved, config)
          pin.injected = true
        }
      }
      const entries = actual.readdirSync(...args)
      if (!pin.injected && pin.fault === "before-create" && basename(path) === "tags") {
        pin.injected = true
        pin.controller.abort()
      }
      return entries
    },
    openSync(path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) {
      if (flags !== "r" && basename(dirname(String(path))) === "admin") {
        pin.creates(basename(String(path)), flags, mode)
        if (pin.fault === "EEXIST" && !pin.injected) {
          actual.writeFileSync(path, "foreign", { flag: "wx" })
          pin.injected = true
        }
      }
      return actual.openSync(path, flags, mode)
    },
    lstatSync(path: fs.PathLike, options?: fs.StatSyncOptions) {
      if (path !== pin.path) return actual.lstatSync(path, options)
      const stat = actual.lstatSync(path, { bigint: true })
      if (pin.fault === "ENOENT") {
        pin.injected = true
        throw Object.assign(new Error("missing"), { code: "ENOENT" })
      }
      if (pin.fault === "symlink") stat.isFile = () => false
      else if (pin.fault === "size") stat.size++
      else if (pin.fault === "changed") stat.ctimeNs++
      else return stat
      pin.injected = true
      return stat
    },
    realpathSync: Object.assign(vi.fn(actual.realpathSync), {
      native(path: string) {
        if (path !== pin.path || pin.fault !== "junction") return actual.realpathSync.native(path)
        pin.injected = true
        return `${path}.redirected`
      },
    }),
  }
})

vi.mock(import("../protection/git-index"), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    read(path: string, stat: fs.BigIntStats) {
      const bytes = actual.read(path, stat)
      if (path !== pin.path) return bytes
      if (pin.fault === "hash") bytes.writeUInt8(bytes.readUInt8(0) ^ 1)
      else if (pin.fault === "abort") pin.controller.abort()
      else return bytes
      pin.injected = true
      return bytes
    },
  }
})

async function rejected(fault: string) {
  const folder = realpathSync.native(mkdtempSync(join(process.cwd(), ".candidate-pin-")))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  pin.controller = new AbortController()
  pin.fault = fault
  pin.injected = false
  pin.blocked.mockClear()
  pin.creates.mockClear()
  const action = candidate({
    folder,
    gitCommand,
    signal: pin.controller.signal,
    format: "sha1",
    original: undefined,
    path: "file",
    desired: { mode: "100644", bytes: Buffer.from("synthetic") },
  })
  await expect(action).rejects.toMatchObject({ code: "unsupported", message: "unsupported" })
  expect(pin.injected).toBe(true)
  expect(pin.blocked).not.toHaveBeenCalled()
  return folder
}

test.each(["before-create", "EEXIST", "admin", "replace"])(
  "R09-AC1 관리 파일 생성 중 취소·선점·교체는 Git을 막고 타인 자료를 보존한다: %s",
  async (fault) => {
    const folder = await rejected(fault)
    if (fault === "before-create") {
      expect(pin.creates).not.toHaveBeenCalled()
      expect(readdirSync(folder)).toEqual([])
      return
    }
    const root = readdirSync(folder).find((name) => name.startsWith("candidate-"))
    const admin = join(folder, String(root), "admin")
    const moved = join(folder, "moved")
    if (fault === "admin") {
      expect(pin.creates).not.toHaveBeenCalled()
      expect(readdirSync(admin)).toEqual([])
      expect(readdirSync(moved).sort()).toEqual(["objects", "refs"])
    } else {
      expect(pin.creates.mock.calls).toEqual([["config", "wx", 0o600]])
      expect(readdirSync(admin).sort()).toEqual(["config", "objects", "refs"])
      const bytes = fault === "EEXIST" ? Buffer.from("foreign") : readFileSync(moved)
      expect(readFileSync(join(admin, "config"))).toEqual(bytes)
    }
  },
)

test.each(["ENOENT", "symlink", "junction", "size", "hash", "stamp", "abort"])(
  "R09-AC1 실행본 검증 실패·시작 직전 취소 시 다른 Git도 실행하지 않는다: %s",
  async (fault) => {
    const folder = await rejected(fault)
    expect(pin.creates.mock.calls).toEqual([
      ["config", "wx", 0o600],
      ["HEAD", "wx", 0o600],
    ])
    expect(readdirSync(folder)).toEqual([])
  },
)
