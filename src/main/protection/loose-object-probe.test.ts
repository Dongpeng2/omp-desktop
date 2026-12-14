import { execFileSync, spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { deflateSync, inflateSync } from "node:zlib"
import { afterAll, beforeAll, expect, test } from "vitest"
import { directGit } from "../git/candidate-oracle.fixture"
import { gitCommand, run } from "../git/command"
import { read } from "./git-index"

let base: string
let probe: string
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-loose-probe-"))
  const output = join(base, "probe")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output, "--index-probe"], {
    windowsHide: true,
  })
  probe = join(output, "mutation.exe")
})
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 3 })
})

function identity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true })
  return `${dev}:${ino}`
}

function fixture(format: "sha1" | "sha256", bytes: Buffer = Buffer.from("한글\0\r\n끝")) {
  const root = mkdtempSync(join(base, "root-"))
  const admin = join(root, ".git")
  const objects = join(admin, "objects")
  const raw = Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])
  const oid = hash(format, raw)
  const fan = join(objects, oid.slice(0, 2))
  mkdirSync(fan, { recursive: true })
  const chain: string[] = []
  for (let p = root; dirname(p) !== p; p = dirname(p)) chain.unshift(identity(p))
  const token = randomUUID()
  const command = [
    "O1",
    token,
    Buffer.from(root).toString("base64"),
    chain.join(","),
    identity(admin),
    identity(objects),
    identity(fan),
    oid,
    bytes.length,
  ].join(" ")
  const temp = join(fan, `.omp-${token}.tmp`)
  const target = join(fan, oid.slice(2))
  return { command, admin, objects, fan, target, temp, oid, raw, bytes }
}

async function send(command: string, bytes: Buffer, exit = 0, fault?: string, helper = probe) {
  const child = spawn(helper, [], {
    cwd: base,
    windowsHide: true,
    timeout: 3500,
    env: { SystemRoot: process.env.SystemRoot, TEMP: base, TMP: base, INDEX_PROBE_FAULT: fault },
  })
  const closed = once(child, "close")
  const lines = createInterface({ input: child.stdout })
  const result: string[] = []
  let error = ""
  child.stderr.on("data", (chunk) => {
    error += chunk
  })
  child.stdin.write(`${command}\n`)
  for await (const line of lines) {
    result.push(line)
    if (line === "READY") child.stdin.write(bytes)
  }
  expect(await closed, result.join(", ")).toEqual([exit, null])
  expect(error).toBe("")
  return result
}

function snapshot(path: string) {
  const { mtimeNs, nlink } = lstatSync(path, { bigint: true })
  return { id: identity(path), mtimeNs, nlink, digest: hash("sha256", readFileSync(path)) }
}

test.each(["sha1", "sha256"] as const)(
  "O1 탐침: %s 압축이 달라도 같은 원문만 재사용한다",
  async (format) => {
    const { command, bytes, raw, target, fan, oid } = fixture(format)
    writeFileSync(target, deflateSync(raw, { level: 0 }))
    const before = snapshot(target)
    expect(await send(command, bytes)).toEqual(["READY", `REUSED ${before.id}`, "DONE"])
    expect(snapshot(target)).toEqual(before)
    expect(readdirSync(fan)).toEqual([oid.slice(2)])
  },
)

test.each([
  ["원문", "conflict"],
  ["헤더", "conflict"],
  ["체크섬", "conflict"],
  ["잘린 압축", "conflict"],
  ["남은 압축", "conflict"],
  ["해제 상한", "conflict"],
  ["입력 상한", "unsupported"],
  ["추가 링크", "unsupported"],
  ["ACL", "unsupported"],
])("O1 탐침: %s 충돌 시 선점한 객체는 보존하고 자기 임시본만 정리한다", async (kind, code) => {
  const { command, bytes, raw, target, fan, oid } = fixture("sha256")
  let data = deflateSync(raw)
  if (kind === "원문") {
    // 같은 길이와 Adler-32를 가진 서로 다른 원문.
    const changed = Buffer.from(raw)
    changed[7] = raw.readUInt8(7) + 1
    changed[8] = raw.readUInt8(8) - 2
    changed[9] = raw.readUInt8(9) + 1
    const other = deflateSync(changed)
    expect(other.subarray(-4)).toEqual(data.subarray(-4))
    data = other
  }
  if (kind === "헤더") data[0] = 0
  if (kind === "체크섬") data[data.length - 1] = data.readUInt8(data.length - 1) ^ 1
  if (kind === "잘린 압축") data = Buffer.concat([data.subarray(0, -5), data.subarray(-4)])
  if (kind === "남은 압축")
    data = Buffer.concat([data.subarray(0, -4), Buffer.alloc(1), data.subarray(-4)])
  if (kind === "해제 상한") {
    const bomb = deflateSync(Buffer.concat([raw, Buffer.alloc(2 * 1024 * 1024)]))
    data = Buffer.concat([bomb.subarray(0, -4), data.subarray(-4)])
  }
  if (kind === "입력 상한") data = Buffer.alloc(1024 * 1024 + 65537)
  writeFileSync(target, data)
  if (kind === "추가 링크") linkSync(target, join(base, "alias"))
  if (kind === "ACL")
    execFileSync(
      join(process.env.SystemRoot as string, "System32", "icacls.exe"),
      [target, "/inheritance:d"],
      {
        cwd: base,
        windowsHide: true,
      },
    )
  const before = snapshot(target)
  expect(await send(command, bytes, 1)).toEqual(["READY", `ERROR ${code}`])
  expect(snapshot(target)).toEqual(before)
  expect(readdirSync(fan)).toEqual([oid.slice(2)])
})

test("제품 helper는 유효한 O1 요청에도 파일을 만들거나 변경하지 않는다", async () => {
  const output = join(base, "product")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output], { windowsHide: true })
  const { command, bytes, admin, fan, objects } = fixture("sha1")
  const index = join(admin, "index")
  writeFileSync(index, "원본")
  const before = snapshot(index)
  const directories = [admin, objects, fan]
  const state = () =>
    directories.map((path) => ({
      id: identity(path),
      mtime: lstatSync(path, { bigint: true }).mtimeNs,
      names: readdirSync(path),
    }))
  const entries = state()
  expect(await send(command, bytes, 1, "created", join(output, "mutation.exe"))).toEqual([
    "ERROR invalid",
  ])
  expect(snapshot(index)).toEqual(before)
  expect(state()).toEqual(entries)
})

test.each(["created", "linked"])(
  "O1 탐침: %s 직후 종료 시 임시본과 게시본을 구별하고 잔류물을 보존한다",
  async (step) => {
    const { command, bytes, raw, temp, fan, oid, target } = fixture("sha1")
    expect(await send(command, bytes, 91, step)).toEqual(["READY"])
    const remaining = snapshot(temp)
    if (step === "created") {
      expect(readFileSync(temp)).toEqual(Buffer.alloc(0))
      expect(remaining.nlink).toBe(1n)
      expect(readdirSync(fan)).not.toContain(oid.slice(2))
    } else {
      expect(inflateSync(readFileSync(temp))).toEqual(raw)
      expect(remaining.nlink).toBe(2n)
      expect(snapshot(target)).toEqual(remaining)
    }
    expect(await send(command, bytes, 1)).toEqual(["READY", "ERROR conflict"])
    expect(snapshot(temp)).toEqual(remaining)
    if (step === "linked") expect(snapshot(target)).toEqual(remaining)
  },
)

test.each(["before-link", "after-link"])(
  "O1 탐침: %s 링크 수가 바뀌면 모든 이름을 보존한다",
  async (step) => {
    const { command, bytes, raw, temp, fan, oid, target } = fixture("sha256")
    expect(await send(command, bytes, 1, step)).toEqual(["READY", "ERROR unsupported"])
    const remaining = snapshot(temp)
    expect(snapshot(`${temp}.peer`)).toEqual(remaining)
    expect(inflateSync(readFileSync(temp))).toEqual(raw)
    expect(remaining.nlink).toBe(step === "before-link" ? 2n : 3n)
    if (step === "before-link") expect(readdirSync(fan)).not.toContain(oid.slice(2))
    else expect(snapshot(target)).toEqual(remaining)
  },
)

test.each(["admin", "objects", "fan"] as const)(
  "O1 탐침: %s 디렉터리 정체가 바뀌면 생성하지 않는다",
  async (name) => {
    const sample = fixture("sha1")
    const { command, bytes, fan } = sample
    const original = sample[name]
    renameSync(original, `${original}.old`)
    mkdirSync(fan, { recursive: true })
    expect(await send(command, bytes, 1)).toEqual(["READY", "ERROR conflict"])
    expect(readdirSync(fan)).toEqual([])
    expect(readdirSync(`${original}.old${fan.slice(original.length)}`)).toEqual([])
  },
)

test("O1 탐침: 미리 고정한 fan-out이 없어져도 만들지 않는다", async () => {
  const { command, bytes, fan, objects } = fixture("sha256")
  renameSync(fan, join(objects, "old"))
  expect(await send(command, bytes, 1)).toEqual(["READY", "ERROR conflict"])
  expect(readdirSync(objects)).toEqual(["old"])
})

test("O1 탐침: 수신 전 크기 제한과 수신 후 객체 해시를 검사한다", async () => {
  const { command, bytes, fan } = fixture("sha1")
  expect(await send(command.replace(/ [0-9]+$/, " 1048577"), bytes, 1)).toEqual(["ERROR invalid"])
  expect(await send(command, Buffer.alloc(bytes.length), 1)).toEqual(["READY", "ERROR conflict"])
  expect(readdirSync(fan)).toEqual([])
})

test.each([0, 1024 * 1024])("O1 탐침: 경계 크기 %i바이트를 보존한다", async (length) => {
  const { command, bytes, raw, target } = fixture("sha256", Buffer.alloc(length, 7))
  const result = await send(command, bytes)
  expect(result).toEqual(["READY", `CREATED ${identity(target)}`, "DONE"])
  expect(inflateSync(readFileSync(target)).equals(raw)).toBe(true)
})

// O1이 다룬 경로를 Git에 넘기지 않는다. 별도 합성 사본 하나만 읽는다.
test.each(["sha1", "sha256"] as const)(
  "O1 탐침: %s 새 객체의 사본을 cat-file로 읽는다",
  async (format) => {
    const { command, bytes, raw, target, fan, oid } = fixture(format)
    const result = await send(command, bytes)
    expect(readdirSync(fan)).toEqual([oid.slice(2)])
    expect(result).toEqual(["READY", `CREATED ${identity(target)}`, "DONE"])
    expect(lstatSync(target).nlink).toBe(1)
    expect(inflateSync(readFileSync(target))).toEqual(raw)

    const cwd = mkdtempSync(join(base, "copy-"))
    const admin = join(cwd, ".git")
    const copy = join(admin, "objects", oid.slice(0, 2), oid.slice(2))
    mkdirSync(dirname(copy), { recursive: true })
    copyFileSync(target, copy)
    expect(identity(copy)).not.toBe(identity(target))
    mkdirSync(join(admin, "refs"))
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n")
    if (format === "sha256")
      writeFileSync(
        join(admin, "config"),
        "[core]\nrepositoryformatversion=1\n[extensions]\nobjectformat=sha256\n",
      )
    const stat = lstatSync(directGit, { bigint: true })
    expect(stat.isFile() && stat.ino !== 0n && stat.size === 4383048n).toBe(true)
    expect(realpathSync.native(directGit)).toBe(directGit)
    expect(hash("sha256", read(directGit, stat))).toBe(
      "1a0043555d254618f2d56c936c3d9a1fbfb878bc878416a133c346bc7835eda9",
    )
    const { args, options } = gitCommand(cwd)
    args.push("--no-replace-objects", `--git-dir=${admin}`, `--work-tree=${cwd}`)
    const env = { ...options.env, HOME: cwd, USERPROFILE: cwd, XDG_CONFIG_HOME: cwd }
    expect(
      await run({ executable: directGit, args, options: { ...options, env } }, [
        "cat-file",
        "blob",
        oid,
      ]),
    ).toEqual(bytes)
  },
)
