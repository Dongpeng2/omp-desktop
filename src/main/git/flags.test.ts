import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { decodeIndex } from "./flags"

function repository(format: "sha1" | "sha256") {
  const home = mkdtempSync(join(tmpdir(), "desktop-index-"))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, "repo")
  mkdirSync(cwd)
  const run = (args: string[], input?: string) =>
    execFileSync(
      process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git",
      [
        "--no-optional-locks",
        "--no-lazy-fetch",
        "--literal-pathspecs",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "submodule.recurse=false",
        ...args,
      ],
      {
        cwd,
        input,
        shell: false,
        windowsHide: true,
        encoding: "utf8",
        timeout: 5000,
        env: {
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          GIT_CEILING_DIRECTORIES: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_ATTR_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ALLOW_PROTOCOL: "",
        },
      },
    ).trimEnd()
  const git = (...args: string[]) => run(args)
  git("init", "-q", "--template=", `--object-format=${format}`)
  return { git, run, cwd, index: () => readFileSync(join(cwd, ".git", "index")) }
}

function signed(body: Buffer) {
  return Buffer.concat([body, createHash("sha1").update(body).digest()])
}

function unsupported(bytes: Buffer) {
  expect(() => decodeIndex(bytes, "sha1")).toThrow(expect.objectContaining({ code: "unsupported" }))
}

test("R09-AC1 Git v2의 UTF-8 경로와 실행 모드, 원본 blob을 구분한다", () => {
  const { git, cwd, index } = repository("sha1")
  const relativePath = "-한글 [a].txt"
  writeFileSync(join(cwd, relativePath), "original")
  git("add", "--chmod=+x", "--", relativePath)
  const oid = git("hash-object", "--no-filters", "--", relativePath)
  expect(decodeIndex(index(), "sha1")).toEqual([
    { relativePath, mode: "100755", oid, stage: 0, intent: false, skip: false, assume: false },
  ])
})

test("R09-AC1 읽기 전용 목록에서만 링크와 서브모듈의 인덱스 모드를 구분한다", () => {
  const { run, git, index } = repository("sha1")
  const oid = run(["hash-object", "-w", "--stdin"], "target")
  git("update-index", "--add", "--cacheinfo", `120000,${oid},link`)
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},module`)
  const bytes = index()
  unsupported(bytes)
  expect(decodeIndex(bytes, "sha1", "capture")).toMatchObject([
    { relativePath: "link", mode: "120000", oid },
    { relativePath: "module", mode: "160000", oid: "1".repeat(40) },
  ])
  const body = bytes.subarray(0, -20)
  body.writeUInt32BE(0o040000, 36)
  expect(() => decodeIndex(signed(body), "sha1", "capture")).toThrow("unsupported")
})

test("R09-AC1 SHA-256 v3의 추가 예정·작업 제외·변경 무시 표시를 따로 보존한다", () => {
  const { git, cwd, index } = repository("sha256")
  for (const file of ["assume", "intent", "skip"]) writeFileSync(join(cwd, file), "content")
  git("add", "--", "assume", "skip")
  git("add", "-N", "--", "intent")
  git("update-index", "--assume-unchanged", "--", "assume")
  git("update-index", "--skip-worktree", "--", "skip")
  const oid = git("hash-object", "--no-filters", "--", "assume")
  const empty = git("hash-object", "--stdin")
  const regular = { mode: "100644", oid, stage: 0, intent: false, skip: false, assume: false }
  expect(decodeIndex(index(), "sha256")).toEqual([
    { ...regular, relativePath: "assume", assume: true },
    { ...regular, relativePath: "intent", intent: true, oid: empty },
    { ...regular, relativePath: "skip", skip: true },
  ])
})

test("R09-AC1 충돌 단계는 모두 보존하고 경로·단계 중복과 역순은 거부한다", () => {
  const { run, index } = repository("sha1")
  const conflicts = [1, 2, 3].map((stage) => ({
    stage,
    relativePath: "x",
    oid: run(["hash-object", "-w", "--stdin"], `version ${stage}`),
    mode: "100644",
    intent: false,
    skip: false,
    assume: false,
  }))
  run(
    ["update-index", "--index-info"],
    conflicts.map(({ oid, stage }) => `100644 ${oid} ${stage}\tx\n`).join(""),
  )
  const bytes = index()
  expect(decodeIndex(bytes, "sha1")).toEqual(conflicts)
  // Git v2 SHA-1, 1 byte name: 12 byte header, 64 bytes per entry.
  const body = bytes.subarray(0, -20)
  body.writeUInt16BE(0x1001, 12 + 64 + 60)
  unsupported(signed(body))
  body.writeUInt16BE(0x0001, 12 + 60)
  unsupported(signed(body))
  body.write("z", 12 + 62)
  unsupported(signed(body))
})

test("R09-AC1 잘린 인덱스와 체크섬·형식·길이·패딩·경로 오류를 깨끗한 상태로 보지 않는다", () => {
  const { git, cwd, index } = repository("sha1")
  writeFileSync(join(cwd, "abcdef"), "data")
  git("add", "abcdef")
  const bytes = index()
  const body = bytes.subarray(0, -20)
  for (const length of [0, 12, 73, 80, body.length - 1])
    unsupported(signed(body.subarray(0, length)))
  unsupported(bytes.subarray(0, -1))
  const corrupt = Buffer.from(bytes)
  corrupt[20] = corrupt.readUInt8(20) ^ 1
  unsupported(corrupt)
  unsupported(Buffer.alloc(16 * 1024 * 1024))
  for (const [offset, hex] of [
    [0, "c4"],
    [4, "00000004"],
    [8, "00000000"],
    [8, "ffffffff"],
    [36, "0000a000"],
    [36, "0000e000"],
    [36, "00004000"],
    [52, "00".repeat(20)],
    [72, "0005"],
    [72, "0fff"],
    [72, "4006"],
    [74, "ff"],
    [83, "01"],
  ] as const) {
    const invalid = Buffer.from(body)
    invalid.write(hex, offset, "hex")
    unsupported(signed(invalid))
  }
  for (const path of [
    "../foo",
    "a//foo",
    "/abcde",
    "a/./bc",
    ".Git/x",
    "C:/foo",
    "a\\file",
    "a\nfile",
  ]) {
    const invalid = Buffer.from(body)
    invalid.write(path, 74)
    unsupported(signed(invalid))
  }
  for (const type of ["link", "sdir", "REUC", "TEST"]) {
    unsupported(signed(Buffer.concat([body, Buffer.from(type), Buffer.alloc(4)])))
  }
  const v3 = Buffer.from(body)
  v3.writeUInt32BE(3, 4)
  v3.writeUInt16BE(0x4006, 72)
  v3.write("abcdef", 76)
  unsupported(signed(v3.subarray(0, 75)))
  for (const flags of [0, 1, 0x8000, 0x2000]) {
    v3.writeUInt16BE(flags, 74)
    unsupported(signed(v3))
  }
})

test("R09-AC1 일반 TREE 캐시와 무효화된 캐시는 허용하되 손상된 확장은 거부한다", () => {
  const { run, git, index } = repository("sha1")
  const oid = run(["hash-object", "-w", "--stdin"], "original")
  const subtree = run(["mktree"], `100644 blob ${oid}\tfile\n`)
  const root = run(["mktree"], `040000 tree ${subtree}\tdir\n`)
  git("read-tree", root)
  const bytes = index()
  expect(decodeIndex(bytes, "sha1")).toEqual([
    {
      relativePath: "dir/file",
      mode: "100644",
      oid,
      stage: 0,
      intent: false,
      skip: false,
      assume: false,
    },
  ])
  const body = bytes.subarray(0, -20)
  const tree = body.indexOf("TREE")
  expect(tree).toBeGreaterThan(0)
  const unsafe = Buffer.from(body)
  unsafe.write("C:x", body.indexOf("dir", tree))
  unsupported(signed(unsafe))
  unsupported(signed(body.subarray(0, -1)))
  unsupported(signed(Buffer.concat([body, body.subarray(tree)])))
  body.writeUInt32BE(body.length - tree - 9, tree + 4)
  unsupported(signed(body.subarray(0, -1)))
  git("update-index", "--cacheinfo", `100755,${oid},dir/file`)
  expect(decodeIndex(index(), "sha1")).toMatchObject([{ relativePath: "dir/file", mode: "100755" }])
})
