import { ChildProcess, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import * as diagnosticsChannel from "node:diagnostics_channel"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { candidate } from "./candidate-oracle.fixture"
import { gitCommand } from "./command"

vi.mock("node:child_process", async (importOriginal) => {
  const childProcess = await importOriginal<typeof import("node:child_process")>()
  return { ...childProcess, spawn: vi.fn(childProcess.spawn) }
})

function fixture(format: "sha1" | "sha256" = "sha1") {
  const base = realpathSync.native(mkdtempSync(join(process.cwd(), ".candidate-")))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, "본체")
  const folder = join(base, "private")
  const home = join(base, "home")
  for (const path of [cwd, folder, home]) mkdirSync(path)
  function run(command: string[], index?: string) {
    const { executable, args, options } = gitCommand(cwd)
    return execFileSync(executable, [...args, ...command], {
      ...options,
      env: {
        ...options.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: home,
        GIT_INDEX_FILE: index,
      },
    }).toString()
  }
  const git = (...command: string[]) => run(command)
  git("init", "-q", "--template=", "-b", "main", `--object-format=${format}`)
  function list(bytes: Buffer, ...args: string[]) {
    const copy = join(base, "verify")
    writeFileSync(copy, bytes)
    return run(["ls-files", "--stage", "-z", ...args], copy)
  }
  return {
    cwd,
    git,
    list,
    index: join(cwd, ".git", "index"),
    options: { folder, format, gitCommand },
  }
}

test.each(["sha1", "sha256"] as const)(
  "R09-AC1 고정한 관리 파일로 래퍼 없이 해시·인덱스만 실행한다: %s",
  async (format) => {
    const { options } = fixture(format)
    vi.mocked(spawn).mockClear()
    const metadata: Buffer[][] = []
    const processes: string[] = []
    const observer = (value: unknown) => {
      if (
        value &&
        typeof value === "object" &&
        "process" in value &&
        value.process instanceof ChildProcess
      ) {
        const child = value.process
        child.once("spawn", () => processes.push(child.spawnfile))
      }
    }
    const channel = diagnosticsChannel.channel("child_process")
    channel.subscribe(observer)
    try {
      const selected = await candidate({
        ...options,
        original: undefined,
        path: "한글",
        desired: { mode: "100644", bytes: Buffer.from("파일 본문") },
        gitCommand(cwd) {
          const admin = join(dirname(cwd), "admin")
          metadata.push([readFileSync(join(admin, "config")), readFileSync(join(admin, "HEAD"))])
          return gitCommand(cwd)
        },
      })
      expect(selected.bytes.subarray(0, 4).toString()).toBe("DIRC")
      const config =
        format === "sha1"
          ? "[core]\n\trepositoryformatversion = 0\n"
          : "[extensions]\n\tobjectformat = sha256\n[core]\n\trepositoryformatversion = 1\n"
      const expected = [
        Buffer.from(
          `${config}\tfilemode = false\n\tbare = true\n\tsymlinks = false\n\tignorecase = true\n`,
        ),
        Buffer.from("ref: refs/heads/main\n"),
      ]
      expect(metadata).toEqual([expected, expected])
      expect(processes).toEqual(
        Array(2).fill(
          process.env.OMP_TEST_GIT ?? String.raw`C:\Program Files\Git\mingw64\bin\git.exe`,
        ),
      )
      expect(spawn).toHaveBeenCalledTimes(2)
      const calls = vi.mocked(spawn).mock.calls
      expect(calls.map(([, args]) => args?.slice(-3))).toEqual([
        ["hash-object", "--no-filters", "--stdin"],
        ["update-index", "-z", "--index-info"],
      ])
      for (const [, args, options] of calls) {
        const cwd = String(options?.cwd)
        expect(args?.slice(-5, -3)).toEqual([
          `--git-dir=${join(dirname(cwd), "admin")}`,
          `--work-tree=${cwd}`,
        ])
        expect(options).toMatchObject({
          detached: true,
          shell: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        })
      }
    } finally {
      channel.unsubscribe(observer)
    }
  },
)
test("R09-AC1 최초 인덱스에 빈 파일을 정확한 이름으로 추가하고 임시 저장소를 지운다", async () => {
  const { list, options } = fixture()
  const path = "-한글 [a].txt"
  const desired = { mode: "100644", bytes: Buffer.alloc(0) }
  const result = await candidate({ ...options, original: undefined, path, desired })
  expect(result.oid).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391")
  expect(result.bytes.readUInt32BE(4)).toBe(2)
  expect(readdirSync(options.folder)).toEqual([])
  expect(list(result.bytes)).toBe(`100644 ${result.oid} 0\t${path}\0`)
})

function snapshot(dir: string) {
  const result = new Map()
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name)
      const { ino, mtimeNs } = statSync(path, { bigint: true })
      result.set(path, [
        ino,
        mtimeNs,
        createHash("sha256").update(readFileSync(path)).digest("hex"),
      ])
    }
  }
  return result
}

test("R09-AC1 SHA-256에서 모드와 내용만 바꾸고 다른 표시·stat·작업 파일·원 인덱스 시각을 보존한다", async () => {
  const { cwd, git, index, list, options } = fixture("sha256")
  const path = "-한글 [a].txt"
  for (const name of [path, "HEAD", "config", "assume", "skip"])
    writeFileSync(join(cwd, name), name)
  git("add", ".")
  git("update-index", "--assume-unchanged", "assume")
  git("update-index", "--skip-worktree", "skip")
  writeFileSync(join(cwd, "intent"), "other")
  git("add", "-N", "intent")
  const others = ["--debug", "--", "HEAD", "config", "assume", "skip", "intent"]
  const previous = git("ls-files", "--stage", "-z", ...others)
  utimesSync(index, 1234567890, 1234567890)
  const before = snapshot(cwd)
  const original = readFileSync(index)
  const desired = { mode: "100755", bytes: Buffer.from("수정\r\n마지막") }
  const result = await candidate({ ...options, original, path, desired })
  expect(snapshot(cwd)).toEqual(before)
  expect(readFileSync(index)).toEqual(original)
  expect(readdirSync(options.folder)).toEqual([])
  expect(list(result.bytes, ...others)).toBe(previous)
  expect(result.oid).toMatch(/^[a-f0-9]{64}$/)
  expect(list(result.bytes)).toContain(`100755 ${result.oid} 0\t${path}\0`)
})

test("R09-AC1 TREE가 있는 인덱스에서 빈 파일 하나만 제거한다", async () => {
  const { cwd, git, index, list, options } = fixture()
  const path = "a/empty"
  for (const name of ["a", "b"]) {
    mkdirSync(join(cwd, name))
    writeFileSync(join(cwd, name, "kept"), "kept")
  }
  writeFileSync(join(cwd, path), "")
  git("add", ".")
  git("write-tree")
  const original = readFileSync(index)
  const others = git("ls-files", "--stage", "-z", "--debug", "--", "a/kept", "b/kept")
  const result = await candidate({ ...options, original, path, desired: null })
  expect(result.oid).toBeNull()
  expect(list(result.bytes, "--debug")).toBe(others)
  expect(readFileSync(index)).toEqual(original)
  expect(readFileSync(join(cwd, path))).toEqual(Buffer.alloc(0))
  expect(readdirSync(options.folder)).toEqual([])
})

test.each(["취소", "시간 초과"])(
  "R09-AC1 첫 Git 작업 중 %s 시 후보나 임시 잠금을 남기지 않는다",
  async (stop) => {
    const { options } = fixture()
    vi.mocked(spawn).mockClear()
    const controller = new AbortController()
    const action = candidate({
      ...options,
      original: undefined,
      path: "cancel",
      desired: { mode: "100644", bytes: Buffer.from("pending") },
      signal: controller.signal,
      gitCommand(cwd) {
        const command = gitCommand(cwd)
        if (stop === "취소") queueMicrotask(() => controller.abort())
        else command.options.timeout = 1
        return command
      },
    })
    await expect(action).rejects.toMatchObject({ code: "unsupported", message: "unsupported" })
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toContain("hash-object")
    expect(readdirSync(options.folder)).toEqual([])
  },
)

test("R09-AC1 update-index 시간 초과 시 전용 폴더에 남은 index.lock도 정리한다", async () => {
  const { options } = fixture()
  let calls = 0
  let observed = false
  const action = candidate({
    ...options,
    original: undefined,
    path: "late",
    desired: { mode: "100644", bytes: Buffer.from("pending") },
    gitCommand(cwd) {
      const command = gitCommand(cwd)
      if (++calls === 2) {
        command.options.timeout = 1
        // 자식 시작 뒤 강제 종료로 남는 잠금 파일을 같은 전용 폴더에서 재현한다.
        queueMicrotask(() => {
          const lock = join(dirname(cwd), "index.lock")
          try {
            writeFileSync(lock, "partial", { flag: "wx" })
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
          }
          observed = existsSync(lock)
        })
      }
      return command
    },
  })
  await expect(action).rejects.toMatchObject({ code: "unsupported" })
  expect(observed).toBe(true)
  expect(readdirSync(options.folder)).toEqual([])
})

test("R09-AC1 마지막 intent-to-add를 전체 Stage하면 v2가 되고 원본 훅·필터를 실행하지 않는다", async () => {
  const { cwd, index, git, list, options } = fixture()
  const path = "intent"
  writeFileSync(join(cwd, path), "본문\n")
  git("add", "-N", path)
  const original = readFileSync(index)
  expect(original.readUInt32BE(4)).toBe(3)
  const hooks = join(cwd, ".git", "hooks")
  mkdirSync(hooks)
  writeFileSync(join(hooks, "post-index-change"), '#!/bin/sh\necho ran > "$0.ran"\n')
  writeFileSync(join(cwd, ".gitattributes"), "* filter=trap\n")
  git("config", "filter.trap.required", "true")
  git("config", "filter.trap.clean", "exit 1")
  const before = snapshot(cwd)
  const desired = { mode: "100644", bytes: readFileSync(join(cwd, path)) }
  const result = await candidate({ ...options, original, path, desired })
  expect(result.bytes.readUInt32BE(4)).toBe(2)
  expect(list(result.bytes)).toBe(`100644 ${result.oid} 0\tintent\0`)
  expect(snapshot(cwd)).toEqual(before)
  expect(readdirSync(options.folder)).toEqual([])
})

test("R09-AC1 다른 항목을 지우는 파일·폴더 충돌은 Git이 성공해도 폐기한다", async () => {
  const { cwd, index, git, options } = fixture()
  mkdirSync(join(cwd, "a"))
  writeFileSync(join(cwd, "a", "kept"), "must remain")
  git("add", ".")
  const original = readFileSync(index)
  const desired = { mode: "100644", bytes: Buffer.from("replacement") }
  await expect(candidate({ ...options, original, path: "a", desired })).rejects.toThrow(
    "unsupported",
  )
  expect(readFileSync(index)).toEqual(original)
  expect(readdirSync(options.folder)).toEqual([])
})

test("R09-AC1 Git의 파일 조회 전 원본 인덱스 안의 짧은 이름 별칭도 차단한다", async () => {
  const { cwd, index, git, options } = fixture()
  writeFileSync(join(cwd, "other~1.txt"), "unchanged")
  git("add", ".")
  let started = false
  await expect(
    candidate({
      ...options,
      original: readFileSync(index),
      path: "file",
      desired: { mode: "100644", bytes: Buffer.from("new") },
      gitCommand(cwd) {
        started = true
        return gitCommand(cwd)
      },
    }),
  ).rejects.toThrow("unsupported")
  expect(started).toBe(false)
  expect(readdirSync(options.folder)).toEqual([])
})

test.each(["replacement", "extra", "foreign-lock"])(
  "R09-AC1 전용 폴더의 ID·이름이 다르면 사용하거나 삭제하지 않는다: %s",
  async (kind) => {
    const { options } = fixture()
    let keep = ""
    const action = candidate({
      ...options,
      original: undefined,
      path: "file",
      desired: { mode: "100644", bytes: Buffer.from("new") },
      gitCommand(cwd) {
        if (kind === "replacement") {
          renameSync(cwd, join(options.folder, "moved"))
          mkdirSync(cwd)
          keep = cwd
        } else {
          keep = kind === "extra" ? join(cwd, ".gitconfig") : join(dirname(cwd), "index.lock")
          writeFileSync(keep, "foreign", { flag: "wx" })
        }
        return gitCommand(cwd)
      },
    })
    await expect(action).rejects.toThrow("unsupported")
    if (kind === "replacement") expect(readdirSync(keep)).toEqual([])
    else expect(readFileSync(keep, "utf8")).toBe("foreign")
  },
)

test.each(["bytes", "config", "hook", "executable", "env"])(
  "R09-AC1 변조된 원문·설정·명령은 출력이나 경로를 노출하지 않는다: %s",
  async (kind) => {
    const { options } = fixture()
    const desired = { mode: "100644", bytes: Buffer.from("private") }
    let changed = false
    const action = candidate({
      ...options,
      original: undefined,
      path: "file",
      desired,
      gitCommand(cwd) {
        const command = gitCommand(cwd)
        const config = join(dirname(cwd), "admin", "config")
        if (!existsSync(config)) return command
        changed = true
        if (kind === "bytes") desired.bytes.fill(65)
        if (kind === "config") writeFileSync(config, "[core]\n\tbare = true\n")
        if (kind === "hook") command.args.push("-c", "core.hooksPath=private")
        if (kind === "executable") command.executable = join(cwd, "private.exe")
        if (kind === "env") Object.assign(command.options.env, { GIT_CONFIG_COUNT: "0" })
        return command
      },
    })
    await expect(action).rejects.toMatchObject({ code: "unsupported", message: "unsupported" })
    for (const key of ["cmd", "path", "stdout", "stderr", "cause"]) {
      await expect(action).rejects.not.toHaveProperty(key)
    }
    expect(changed).toBe(true)
    expect(readdirSync(options.folder)).toEqual([])
  },
)

test("R09-AC1 충돌 가능 경로·모드·원문과 불일치하는 인덱스는 Git에 전달하지 않는다", async () => {
  const { cwd, git, index, options } = fixture()
  const path = "keep"
  writeFileSync(join(cwd, path), "old")
  git("add", ".")
  git("update-index", "--assume-unchanged", path)
  const original = readFileSync(index)
  const desired = { mode: "100644", bytes: Buffer.from("new") }
  let started = false
  for (const input of [
    { original, path, desired },
    { original, path: "other", desired, format: "sha256" as const },
    { original, path: "other", desired: { ...desired, mode: "120000" } },
    { original, path: "other", desired: { ...desired, bytes: Buffer.from([0]) } },
    { original, path: "../other", desired },
    { original, path: "other\0nested", desired },
    { original, path: ".git/index", desired },
  ]) {
    await expect(
      candidate({
        ...options,
        ...input,
        gitCommand(cwd) {
          started = true
          return gitCommand(cwd)
        },
      }),
    ).rejects.toThrow("unsupported")
  }
  expect(started).toBe(false)
  expect(readdirSync(options.folder)).toEqual([])
})
