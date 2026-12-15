import { execFileSync, spawn } from "node:child_process"
import { createHash, hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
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
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { deflateSync, inflateSync } from "node:zlib"
import { afterAll, beforeAll, expect, test } from "vitest"
import { z } from "zod"

let base: string
let journal: string
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-loose-probe-"))
  journal = join(base, "intent.db")
  const db = new DatabaseSync(journal)
  try {
    db.exec(`CREATE TABLE intents(id TEXT PRIMARY KEY, o1Token TEXT UNIQUE NOT NULL,
      format TEXT, oid TEXT, admin TEXT, objects TEXT, fan TEXT) STRICT`)
  } finally {
    db.close()
  }
  const output = join(base, "probe")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output, "--index-probe"], {
    windowsHide: true,
  })
})
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 3 })
})

const maxBlob = 1024 * 1024
const dir = z.string().regex(/^\d+:[1-9]\d*$/)
const intent = z
  .strictObject({
    id: z.uuidv4().lowercase(),
    o1Token: z.uuidv4().lowercase(),
    format: z.enum(["sha1", "sha256"]),
    oid: z.string().regex(/^[0-9a-f]+$/),
    admin: dir,
    objects: dir,
    fan: dir,
  })
  .refine(({ format, oid }) => oid.length === (format === "sha1" ? 40 : 64))
type Intent = z.infer<typeof intent>

function directory(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory() || stat.ino === 0n) return null
  return `${stat.dev}:${stat.ino}`
}

function config(format: Intent["format"]) {
  return `[core]\nrepositoryformatversion=1\n[extensions]\nobjectformat=${format}\n`
}

function blob(format: Intent["format"], bytes: Buffer) {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
}

type Sample = {
  root: string
  admin: string
  objects: string
  fan: string
  row: Intent
  bytes: Buffer
}

function fixture(format: Intent["format"], bytes: Buffer = Buffer.from("합성\0객체")) {
  const root = mkdtempSync(join(base, "root-"))
  const admin = join(root, ".git")
  const objects = join(admin, "objects")
  const oid = blob(format, bytes)
  const fan = join(objects, oid.slice(0, 2))
  mkdirSync(fan, { recursive: true })
  writeFileSync(join(admin, "config"), config(format))
  const row = intent.parse({
    id: randomUUID(),
    o1Token: randomUUID(),
    format,
    oid,
    admin: directory(admin),
    objects: directory(objects),
    fan: directory(fan),
  })
  return { root, admin, objects, fan, row, bytes }
}

// 이 탐침에서 만든 두 사본 형식만 받는다. 다른 설정이나 저장소 작업 표식은 거부한다.
function scope(root: string, row: Intent) {
  const admin = join(root, ".git")
  const objects = join(admin, "objects")
  const fan = join(objects, row.oid.slice(0, 2))
  const path = join(admin, "config")
  if (
    directory(admin) !== row.admin ||
    directory(objects) !== row.objects ||
    directory(fan) !== row.fan ||
    readdirSync(admin).some((name) => name !== "config" && name !== "objects")
  )
    return null
  const stat = lstatSync(path)
  const expected = Buffer.from(config(row.format))
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== expected.length) return null
  return readFileSync(path).equals(expected) ? fan : null
}

function record({ root, row, bytes }: Sample) {
  const data = intent.parse(row)
  if (bytes.length > maxBlob || blob(data.format, bytes) !== data.oid || !scope(root, data))
    throw new Error("승인 불일치")
  const db = new DatabaseSync(journal)
  try {
    db.exec("PRAGMA synchronous=FULL")
    db.prepare("INSERT INTO intents VALUES($id,$o1Token,$format,$oid,$admin,$objects,$fan)").run(
      data,
    )
  } finally {
    db.close()
  }
}

function reopen(id: string) {
  const db = new DatabaseSync(journal, { readOnly: true })
  try {
    return intent.safeParse(db.prepare("SELECT * FROM intents WHERE id=?").get(id)).data
  } finally {
    db.close()
  }
}

async function publish(sample: Sample, fault?: "created" | "linked") {
  record(sample)
  const { root, bytes } = sample
  const row = reopen(sample.row.id)
  if (!row || !isDeepStrictEqual(row, sample.row)) throw new Error("의도 기록 불일치")
  const chain: string[] = []
  for (let p = root; dirname(p) !== p; p = dirname(p)) {
    const id = directory(p)
    if (!id) throw new Error("경계 불일치")
    chain.unshift(id)
  }
  const command = [
    "O1",
    row.o1Token,
    Buffer.from(root).toString("base64"),
    chain.join(","),
    row.admin,
    row.objects,
    row.fan,
    row.oid,
    bytes.length,
  ].join(" ")
  const child = spawn(join(base, "probe", "mutation.exe"), [], {
    cwd: base,
    timeout: 3500,
    windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, TEMP: base, TMP: base, INDEX_PROBE_FAULT: fault },
  })
  const closed = once(child, "close")
  const result: string[] = []
  child.stdin.write(`${command}\n`)
  for await (const line of createInterface({ input: child.stdout })) {
    result.push(line)
    if (line === "READY") child.stdin.write(bytes)
  }
  expect(await closed, result.join(", ")).toEqual([fault ? 91 : 0, null])
  return result
}

function inspect(root: string, saved: Intent) {
  const fan = scope(root, saved)
  if (!fan) return "unverified"
  // READY는 임시본의 ID를 주지 않는다. 토큰이 맞아도 소유권을 추정할 수 없다.
  if (lstatSync(join(fan, `.omp-${saved.o1Token}.tmp`), { throwIfNoEntry: false }))
    return "unverified"
  const target = join(fan, saved.oid.slice(2))
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (!stat) return "absent"
  if (!stat.isFile() || stat.nlink !== 1 || stat.size < 8 || stat.size > maxBlob + 65536)
    return "unverified"
  const raw = inflateSync(readFileSync(target), {
    maxOutputLength: maxBlob + 13, // blob 1048576\0
    rejectGarbageAfterEnd: true,
  })
  return hash(saved.format, raw) === saved.oid ? "present" : "unverified"
}

function confirm({ root, row }: Sample) {
  const saved = reopen(row.id)
  if (!saved || !isDeepStrictEqual(row, saved)) return "unverified"
  try {
    return inspect(root, saved)
  } catch (error) {
    // 읽기 실패, 손상된 압축, 해제 한도 초과는 부재의 증거가 아니다.
    if (
      error instanceof Error &&
      "code" in error &&
      /^(?:E[A-Z]+|Z_[A-Z_]+|ERR_BUFFER_TOO_LARGE|ERR_TRAILING_JUNK_AFTER_STREAM_END)$/.test(
        String(error.code),
      )
    )
      return "unverified"
    throw error
  }
}

test.each(["created", "linked"] as const)(
  "O1 의도: %s 직후 강제 종료하면 같은 이름의 임시본도 미확인으로 보존한다",
  async (fault) => {
    const sample = fixture("sha1")
    expect(await publish(sample, fault)).toEqual(["READY"])
    const { fan, row } = sample
    const temp = join(fan, `.omp-${row.o1Token}.tmp`)
    const stat = lstatSync(temp, { bigint: true })
    expect(stat.nlink).toBe(fault === "created" ? 1n : 2n)
    if (fault === "linked")
      expect(lstatSync(join(fan, row.oid.slice(2)), { bigint: true }).ino).toBe(stat.ino)
    expect(confirm(sample)).toBe("unverified")
    expect(lstatSync(temp, { bigint: true }).ino).toBe(stat.ino)
  },
)

test.each(["sha1", "sha256"] as const)(
  "O1 의도: %s 새 객체와 기존 객체를 재개봉 후 같은 게시 상태로 판정한다",
  async (format) => {
    for (const existing of [false, true]) {
      const sample = fixture(format, Buffer.alloc(existing ? 0 : maxBlob, 7))
      const { row, fan } = sample
      const target = join(fan, row.oid.slice(2))
      if (existing) writeFileSync(target, deflateSync("blob 0\0"))
      const result = await publish(sample)
      const { dev, ino } = lstatSync(target, { bigint: true })
      expect(result).toEqual(["READY", `${existing ? "REUSED" : "CREATED"} ${dev}:${ino}`, "DONE"])
      expect(confirm(sample)).toBe("present")
    }
  },
)

test("O1 의도: SHA-1 사본에 SHA-256 OID를 승인해도 실행·의도 기록 전에 거절한다", () => {
  const sample = fixture("sha256")
  writeFileSync(join(sample.admin, "config"), config("sha1"))
  expect(() => record(sample)).toThrow("승인 불일치")
  expect(reopen(sample.row.id)).toBeUndefined()
  expect(readdirSync(sample.fan)).toEqual([])
})

test("O1 의도: ID와 토큰은 각각 유일하며 잘못된 표식이나 길이는 쓰기 전에 거절한다", () => {
  const sample = fixture("sha1")
  record(sample)
  const { row } = sample
  for (const change of [{ id: randomUUID() }, { o1Token: randomUUID() }])
    expect(() => record({ ...sample, row: { ...row, ...change } })).toThrow("UNIQUE constraint")
  for (const change of [
    { o1Token: "ffffffff-ffff-1fff-8fff-ffffffffffff" },
    { o1Token: "FFFFFFFF-FFFF-4FFF-8FFF-FFFFFFFFFFFF" },
    { oid: "a".repeat(64) },
    { oid: "a".repeat(40) },
  ]) {
    const another = fixture("sha1")
    expect(() => record({ ...another, row: { ...another.row, ...change } })).toThrow()
  }
  expect(() => record(fixture("sha256", Buffer.alloc(maxBlob + 1)))).toThrow("승인 불일치")
  expect(confirm(sample)).toBe("absent")
  expect(confirm({ ...sample, row: { ...row, o1Token: randomUUID() } })).toBe("unverified")
})

test.each(["admin", "objects", "fan"] as const)(
  "O1 의도: %s 디렉터리만 교체해도 빈 대상이나 동일 객체로 판정하지 않는다",
  (key) => {
    const sample = fixture("sha256")
    record(sample)
    const old = sample[key]
    renameSync(old, `${old}.old`)
    mkdirSync(old)
    for (const name of readdirSync(`${old}.old`))
      renameSync(join(`${old}.old`, name), join(old, name))
    expect(confirm(sample)).toBe("unverified")
  },
)

test("O1 의도: fan-out이 사라지거나 같은 위치에 접합점이 생겨도 객체 부재로 보지 않는다", () => {
  const sample = fixture("sha1")
  record(sample)
  const { fan } = sample
  renameSync(fan, `${fan}.old`)
  expect(confirm(sample)).toBe("unverified")
  symlinkSync(`${fan}.old`, fan, "junction")
  expect(confirm(sample)).toBe("unverified")
  expect(lstatSync(fan).isSymbolicLink()).toBe(true)
})

test("O1 의도: 단일 링크인 올바른 객체 옆에도 임시 이름을 선점한 외부 파일은 보존한다", () => {
  const sample = fixture("sha256", Buffer.alloc(0))
  record(sample)
  const { fan, row } = sample
  const temp = join(fan, `.omp-${row.o1Token}.tmp`)
  writeFileSync(join(fan, row.oid.slice(2)), deflateSync("blob 0\0"))
  writeFileSync(temp, "외부")
  expect(confirm(sample)).toBe("unverified")
  expect(readFileSync(temp, "utf8")).toBe("외부")
})

test.each(["MERGE_HEAD", "index.lock", "commondir", "config"])(
  "O1 의도: %s 변경은 기록·재개봉 양쪽에서 차단한다",
  (name) => {
    const sample = fixture("sha256")
    record(sample)
    writeFileSync(join(sample.admin, name), config("sha1"))
    expect(confirm(sample)).toBe("unverified")
    expect(() => record(sample)).toThrow("승인 불일치")
  },
)

test.each(["다른 원문", "잘린 압축", "뒤쪽 쓰레기", "해제 상한", "입력 상한", "다른 링크"])(
  "O1 의도: %s 객체를 게시로 오인하거나 수정하지 않는다",
  (kind) => {
    const sample = fixture("sha1", Buffer.alloc(0))
    record(sample)
    const target = join(sample.fan, sample.row.oid.slice(2))
    let data = deflateSync("blob 0\0")
    if (kind === "다른 원문") data = deflateSync("blob 1\0x")
    if (kind === "잘린 압축") data = data.subarray(0, -1)
    if (kind === "뒤쪽 쓰레기") data = Buffer.concat([data, Buffer.alloc(1)])
    if (kind === "해제 상한") data = deflateSync(Buffer.alloc(maxBlob + 14))
    if (kind === "입력 상한") data = Buffer.alloc(maxBlob + 65537)
    writeFileSync(target, data)
    if (kind === "다른 링크") linkSync(target, `${target}.other`)
    const before = lstatSync(target, { bigint: true })
    expect(confirm(sample)).toBe("unverified")
    expect(lstatSync(target, { bigint: true }).ino).toBe(before.ino)
    expect(readFileSync(target).equals(data)).toBe(true)
  },
)
