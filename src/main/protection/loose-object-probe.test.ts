import { execFileSync, spawn, spawnSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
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
  symlinkSync,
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
import { compileWitness } from "./ntfs-witness.fixture"

let base: string
let probe: string
let observer: ReturnType<typeof compileWitness>
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-loose-probe-"))
  const output = join(base, "probe")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output, "--index-probe"], {
    windowsHide: true,
  })
  probe = join(output, "mutation.exe")
})
beforeAll(() => {
  observer = compileWitness(base, "ObjectFilePolicy")
}, 35000)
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
  const { mtimeNs, nlink, mode } = lstatSync(path, { bigint: true })
  return { id: identity(path), mtimeNs, nlink, mode, digest: hash("sha256", readFileSync(path)) }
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

// 복사 시 DACL은 대상 부모에서 상속된다. 실제 대상의 소유자·그룹·DACL과 속성을 전후 대조한다.
function policy(path: string) {
  const { helper, options } = observer
  const start = performance.now()
  const result = spawnSync(helper, [], {
    ...options,
    env: { ...options.env, TARGET: path },
    timeout: 3000,
  })
  const elapsed = Math.ceil(performance.now() - start)
  if (result.error || result.status !== 0 || result.stderr || elapsed > 3000)
    throw new Error(`객체 권한 관찰 실패 (실행, ${elapsed}ms)`)
  const pair = /^(0|[1-9]\d{0,9})\r\n([0-9a-f]{64})\r\n$/.exec(result.stdout)
  if (!pair || Number(pair[1]) > 0x7fffffff)
    throw new Error(`객체 권한 관찰 실패 (응답, ${elapsed}ms)`)
  return { flags: Number(pair[1]), acl: pair[2] }
}

test.each([
  ["원문", "conflict", false],
  ["헤더", "conflict", false],
  ["체크섬", "conflict", false],
  ["잘린 압축", "conflict", false],
  ["남은 압축", "conflict", false],
  ["해제 상한", "conflict", false],
  ["입력 상한", "unsupported", false],
  ["추가 링크", "unsupported", false],
  ["ACL", "unsupported", false],
  ["원문", "conflict", true],
  ["해제 상한", "conflict", true],
  ["추가 링크", "unsupported", true],
  ["ACL", "unsupported", true],
  ["hidden", "unsupported", true],
  ["system", "unsupported", true],
  ["ADS", "unsupported", true],
] as const)(
  "O1 탐침: %s 충돌 시 선점한 객체는 보존하고 자기 임시본만 정리한다 (%s, 읽기 전용 %s)",
  async (kind, code, readonly) => {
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
    if (kind === "추가 링크") linkSync(target, `${fan}.alias`)
    if (kind === "ADS") writeFileSync(`${target}:zone`, "외부")
    if (kind === "hidden" || kind === "system")
      execFileSync(
        join(process.env.SystemRoot as string, "System32", "attrib.exe"),
        [kind === "hidden" ? "+H" : "+S", target],
        { cwd: base, windowsHide: true },
      )
    if (kind === "ACL") {
      const original = policy(target)
      execFileSync(
        join(process.env.SystemRoot as string, "System32", "icacls.exe"),
        [target, "/inheritance:d"],
        {
          cwd: base,
          windowsHide: true,
        },
      )
      const changed = policy(target)
      expect(changed.flags).toBe(original.flags)
      expect(changed.acl).not.toBe(original.acl)
    }
    if (readonly) chmodSync(target, 0o444)
    const before = snapshot(target)
    const security = readonly ? policy(target) : undefined
    if (security) {
      expect(before.mode & 0o777n).toBe(0o444n)
      expect(security.flags & 7).toBe(kind === "hidden" ? 3 : kind === "system" ? 5 : 1)
    }
    expect(await send(command, bytes, 1)).toEqual(["READY", `ERROR ${code}`])
    expect(snapshot(target)).toEqual(before)
    if (security) expect(policy(target)).toEqual(security)
    if (kind === "ADS") expect(readFileSync(`${target}:zone`, "utf8")).toBe("외부")
    expect(readdirSync(fan)).toEqual([oid.slice(2)])
  },
)

test("O1 탐침: 객체 이름을 선점한 재분석 지점을 따라가지 않는다", async () => {
  const { command, bytes, raw, fan, target, oid } = fixture("sha1")
  const other = mkdtempSync(join(base, "other-"))
  const outside = join(other, oid.slice(2))
  writeFileSync(outside, deflateSync(raw))
  chmodSync(outside, 0o444)
  symlinkSync(other, target, "junction")
  const before = snapshot(outside)
  const link = identity(target)
  expect(await send(command, bytes, 1)).toEqual(["READY", "ERROR unsupported"])
  expect(lstatSync(target).isSymbolicLink()).toBe(true)
  expect(identity(target)).toBe(link)
  expect(snapshot(outside)).toEqual(before)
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

// Git에는 O1 경로를 넘기지 않는다. 읽기·쓰기 대조군은 각각 별도 합성 사본이다.
function oracle(format: "sha1" | "sha256", oid: string) {
  const cwd = mkdtempSync(join(base, "copy-"))
  const admin = join(cwd, ".git")
  const copy = join(admin, "objects", oid.slice(0, 2), oid.slice(2))
  mkdirSync(dirname(copy), { recursive: true })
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
  return { copy, git: { executable: directGit, args, options: { ...options, env } } }
}

test.each([
  ["sha1", "hash-object"],
  ["sha256", "hash-object"],
  ["sha1", "chmod"],
  ["sha256", "chmod"],
] as const)("O1 탐침: %s %s 읽기 전용 객체를 변경 없이 재사용한다", async (format, source) => {
  const { command, bytes, raw, target, fan, oid } = fixture(format)
  if (source === "hash-object") {
    const { copy, git } = oracle(format, oid)
    const result = await run(git, ["hash-object", "-w", "--stdin"], bytes)
    expect(result.toString().trim()).toBe(oid)
    expect(lstatSync(copy).mode & 0o777).toBe(0o444)
    copyFileSync(copy, target)
    expect(identity(target)).not.toBe(identity(copy))
    expect(readFileSync(target)).toEqual(readFileSync(copy))
  } else {
    writeFileSync(target, deflateSync(raw))
    chmodSync(target, 0o444)
  }
  expect(lstatSync(target).mode & 0o777).toBe(0o444)
  const before = snapshot(target)
  const security = policy(target)
  expect(security.flags & 7).toBe(1)
  expect(await send(command, bytes)).toEqual(["READY", `REUSED ${before.id}`, "DONE"])
  expect(snapshot(target)).toEqual(before)
  expect(policy(target)).toEqual(security)
  expect(readdirSync(fan)).toEqual([oid.slice(2)])
})

test.each(["sha1", "sha256"] as const)(
  "O1 탐침: %s 새 객체의 사본을 cat-file로 읽는다",
  async (format) => {
    const { command, bytes, raw, target, fan, oid } = fixture(format)
    const result = await send(command, bytes)
    expect(readdirSync(fan)).toEqual([oid.slice(2)])
    expect(result).toEqual(["READY", `CREATED ${identity(target)}`, "DONE"])
    expect(lstatSync(target).nlink).toBe(1)
    expect(inflateSync(readFileSync(target))).toEqual(raw)

    const { copy, git } = oracle(format, oid)
    copyFileSync(target, copy)
    expect(identity(copy)).not.toBe(identity(target))
    expect(await run(git, ["cat-file", "blob", oid])).toEqual(bytes)
  },
)
