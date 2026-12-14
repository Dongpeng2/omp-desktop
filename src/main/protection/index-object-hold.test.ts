import { execFileSync, spawn, spawnSync } from "node:child_process"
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
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { deflateSync } from "node:zlib"
import { afterAll, beforeAll, expect, test } from "vitest"
import { candidate } from "../git/candidate"
import { directGit } from "../git/candidate-oracle.fixture"
import { gitCommand, run } from "../git/command"
import { directory, file, read } from "./git-index"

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

function snapshot(path: string) {
  const { dev, ino, mtimeNs, nlink } = lstatSync(path, { bigint: true })
  return { id: `${dev}:${ino}`, mtimeNs, nlink, bytes: readFileSync(path) }
}

const work = Buffer.from("선택한 원문\n")
async function exchange(
  request: (string | number)[],
  data: Buffer,
  prepared?: () => void | Promise<void>,
  helper = probe,
) {
  const child = spawn(helper, [], {
    cwd: base,
    windowsHide: true,
    timeout: 15000,
    env: { SystemRoot: process.env.SystemRoot, TEMP: base, TMP: base },
  })
  const closed = once(child, "close")
  const result: string[] = []
  let error = ""
  child.stderr.on("data", (chunk) => {
    error += chunk
  })
  try {
    child.stdin.write(`${request.join(" ")}\n`)
    for await (const line of createInterface({ input: child.stdout })) {
      result.push(line)
      if (line === "READY") child.stdin.write(data)
      if (line.startsWith("READY ")) {
        child.stdin.write("DATA\n")
        child.stdin.write(data)
      }
      if (line === "PREPARED") {
        await prepared?.()
        child.stdin.write("GO\n")
      }
    }
    expect(await closed).toEqual([result.at(-1) === "DONE" ? 0 : 1, null])
    expect(error).toBe("")
    return result
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
  }
}

// 매번 새로 만든 refs가 빈 사본에서만 고정 MinGit을 실행한다.
function oracle(root: string) {
  expect(process.env.OMP_TEST_GIT).toBe(directGit)
  const stat = file(directGit)
  expect(stat.size).toBe(4383048n)
  expect(hash("sha256", read(directGit, stat))).toBe(
    "1a0043555d254618f2d56c936c3d9a1fbfb878bc878416a133c346bc7835eda9",
  )
  const admin = join(root, ".git")
  expect(dirname(root)).toBe(base)
  expect(readdirSync(join(admin, "refs"))).toEqual([])
  const { args, options } = gitCommand(root)
  args.push("--no-replace-objects", "-c", "gc.auto=0", "-c", "maintenance.auto=false")
  args.push(`--git-dir=${admin}`, `--work-tree=${root}`)
  const env = { ...options.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root }
  return { executable: directGit, args, options: { ...options, env } }
}

function prune(root: string) {
  const { executable, args, options } = oracle(root)
  const result = spawnSync(executable, [...args, "prune", "--expire=2.weeks.ago", "-v"], {
    ...options,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  return result.stdout.trim()
}

async function fixture(format: "sha1" | "sha256", ageDays?: number) {
  const root = mkdtempSync(join(base, "root-"))
  const admin = join(root, ".git")
  const objects = join(admin, "objects")
  const index = join(admin, "index")
  const path = join(root, "edit")
  const header = Buffer.from("444952430000000200000000", "hex")
  const original = Buffer.concat([header, hash(format, header, "buffer")])
  const { bytes: next, oid } = candidate({
    format,
    original,
    path: "edit",
    desired: { mode: "100644", bytes: work },
  })
  if (!oid) throw new Error("후보 객체 없음")
  const fan = join(objects, oid.slice(0, 2))
  const target = join(fan, oid.slice(2))
  mkdirSync(fan, { recursive: true })
  writeFileSync(path, work)
  writeFileSync(index, original)
  const before = snapshot(index)
  const chain: string[] = []
  for (let p = root; dirname(p) !== p; p = dirname(p)) chain.unshift(directory(p))
  const location = [Buffer.from(root).toString("base64"), chain.join(","), directory(admin)]
  const blob = [directory(objects), directory(fan), oid, work.length]
  let old: ReturnType<typeof snapshot> | undefined
  mkdirSync(join(admin, "refs"))
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(
    join(admin, "config"),
    `[core]\nrepositoryformatversion=1\n[extensions]\nobjectformat=${format}\n`,
  )
  if (ageDays !== undefined) {
    const out = await run(oracle(root), ["hash-object", "-w", "--no-filters", "--stdin"], work)
    expect(out.toString().trim()).toBe(oid)
    const stamp = Math.floor(Date.now() / 1000) - ageDays * 86400
    utimesSync(target, stamp, stamp)
    old = snapshot(target)
    expect(old.mtimeNs).toBe(BigInt(stamp) * 1000000000n)
  }
  const reply = await exchange(["O1", randomUUID(), ...location, ...blob], work)
  const object = snapshot(target)
  expect(reply).toEqual(["READY", `${old ? "REUSED" : "CREATED"} ${object.id}`, "DONE"])
  if (old) {
    expect(object).toEqual(old)
    expect(lstatSync(target).mode & 0o777).toBe(0o444)
  }
  const policy = snapshot(join(admin, "config"))
  const command = [
    "I1O",
    randomUUID(),
    ...location,
    Buffer.from("edit").toString("base64"),
    directory(root),
    snapshot(path).id,
    hash("sha256", work),
    before.id,
    hash("sha256", original),
    String(before.mtimeNs / 100n + 116444736000000000n),
    hash("sha256", next),
    next.length,
    ...blob,
    object.id,
    hash("sha256", object.bytes),
    policy.id,
    hash("sha256", policy.bytes),
  ]
  function unchanged() {
    expect(snapshot(index)).toEqual(before)
    expect(readdirSync(admin)).not.toContain("index.lock")
    expect(readFileSync(path)).toEqual(work)
  }
  function published(result: string[]) {
    const { id, bytes, mtimeNs } = snapshot(index)
    expect(result).toEqual([`READY ${id}`, "PREPARED", `PUBLISHED ${id}`, "DONE"])
    expect(bytes).toEqual(next)
    expect(mtimeNs).toBe(before.mtimeNs)
    expect(readdirSync(admin)).not.toContain("index.lock")
    expect(snapshot(target)).toEqual(object)
    expect(readFileSync(path)).toEqual(work)
  }
  return { command, root, admin, objects, fan, target, object, oid, next, unchanged, published }
}

test("I1O 탐침: 잠금 중 객체 쓰기·삭제·이름 교환을 막고 게시 확인 뒤 해제한다", async () => {
  const { command, admin, objects, fan, target, object, next, published } = await fixture("sha256")
  const result = await exchange(command, next, () => {
    expect(readdirSync(admin)).toContain("index.lock")
    expect(() => writeFileSync(target, "외부")).toThrow()
    expect(() => unlinkSync(target)).toThrow()
    for (const name of [target, fan, objects])
      expect(() => renameSync(name, `${name}.old`)).toThrow()
    expect(snapshot(target)).toEqual(object)
  })
  published(result)
  renameSync(target, `${target}.old`)
  expect(snapshot(`${target}.old`)).toEqual(object)
})

test.each(["삭제", "교환", "링크", "압축", "원문", "해제 상한", "권한"] as const)(
  "I1O 탐침: O1 후 %s 변경을 잠금 전에 거절한다",
  async (kind) => {
    const { command, target, object, next, unchanged } = await fixture("sha1")
    const other = `${target}.other`
    if (kind === "삭제") unlinkSync(target)
    if (kind === "교환") {
      renameSync(target, other)
      copyFileSync(other, target)
      expect(snapshot(target).id).not.toBe(object.id)
    }
    if (kind === "링크") linkSync(target, other)
    if (kind === "압축") {
      const raw = Buffer.concat([Buffer.from(`blob ${work.length}\0`), work])
      writeFileSync(target, deflateSync(raw, { level: 0 }))
      expect(snapshot(target).bytes).not.toEqual(object.bytes)
    }
    if (kind === "원문" || kind === "해제 상한") {
      // 압축본 해시가 맞아도 해제한 원문과 크기를 별도로 검사해야 한다.
      const bytes = Buffer.alloc(kind === "원문" ? work.length : 2 * 1024 * 1024)
      const compressed = deflateSync(Buffer.concat([Buffer.from(`blob ${work.length}\0`), bytes]))
      writeFileSync(target, compressed)
      command[19] = hash("sha256", compressed)
    }
    if (kind === "권한")
      execFileSync(
        join(process.env.SystemRoot as string, "System32", "icacls.exe"),
        [target, "/inheritance:d"],
        { cwd: base, windowsHide: true },
      )
    const current = kind === "삭제" ? null : snapshot(target)
    const code = kind === "링크" || kind === "권한" ? "unsupported" : "conflict"
    expect(await exchange(command, next)).toEqual([`ERROR ${code}`])
    unchanged()
    if (current) expect(snapshot(target)).toEqual(current)
    else expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
    if (kind === "교환") expect(snapshot(other)).toEqual(object)
    if (kind === "링크") expect(snapshot(other)).toEqual(current)
  },
)

test("I1O 탐침: 준비 후 새 하드링크가 생기면 게시하지 않고 두 이름을 보존한다", async () => {
  const { command, target, object, next, unchanged } = await fixture("sha256")
  const other = `${target}.other`
  const result = await exchange(command, next, () => linkSync(target, other))
  expect(result).toEqual([
    expect.stringMatching(/^READY \d+:\d+$/),
    "PREPARED",
    "ERROR unsupported",
  ])
  unchanged()
  for (const name of [target, other]) expect(snapshot(name)).toEqual({ ...object, nlink: 2n })
})

test("I1O 탐침: 필드 경계와 제품 도우미의 거절을 구별한다", async () => {
  const { command, next, unchanged, target, object } = await fixture("sha1")
  const output = join(base, "product")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output], { windowsHide: true })
  const product = join(output, "mutation.exe")
  const forms = [
    command.slice(0, 14),
    command.slice(0, 20),
    [...command, "-"],
    command.with(17, "1048577"),
    command.with(21, "-"),
  ]
  for (const fields of [...forms, command.with(0, "I1")])
    expect(await exchange(fields, next)).toEqual(["ERROR invalid"])
  for (const fields of [...forms, command])
    expect(await exchange(fields, next, undefined, product)).toEqual(["ERROR invalid"])
  unchanged()
  expect(snapshot(target)).toEqual(object)
})

test.each(["sha1", "sha256"] as const)(
  "I1O 탐침: %s 잠금 전 prune으로 사라진 오래된 원문을 복구하거나 게시하지 않는다",
  async (format) => {
    const { root, oid, target, command, next, unchanged } = await fixture(format, 21)
    expect(prune(root)).toBe(`${oid} blob`)
    expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
    expect(await exchange(command, next)).toEqual(["ERROR conflict"])
    unchanged()
  },
  20000,
)

test.each(["sha1", "sha256"] as const)(
  "I1O 탐침: %s 오래된 원문은 잠금을 만들기 전 거절하며 Git의 시각 갱신과 구별한다",
  async (format) => {
    const { root, oid, target, object, command, next, unchanged } = await fixture(format, 21)
    expect(await exchange(command, next)).toEqual(["ERROR unsupported"])
    unchanged()
    expect(snapshot(target)).toEqual(object)
    expect(lstatSync(target).mode & 0o777).toBe(0o444)
    // 비교 대상도 refs와 외부 설정이 없는 같은 시험용 사본뿐이다.
    const output = await run(oracle(root), ["hash-object", "-w", "--no-filters", "--stdin"], work)
    expect(output.toString().trim()).toBe(oid)
    const after = snapshot(target)
    expect(after.mtimeNs).toBeGreaterThan(object.mtimeNs)
    expect(after).toEqual({ ...object, mtimeNs: after.mtimeNs })
    unchanged()
  },
  20000,
)

test.each([-1, 2])("I1O 탐침: %i일 된 원문은 고정한 시각 기준 밖이므로 거절한다", async (days) => {
  const { target, object, command, next, unchanged } = await fixture("sha256", days)
  expect(await exchange(command, next)).toEqual(["ERROR unsupported"])
  unchanged()
  expect(snapshot(target)).toEqual(object)
})

test.each(["gc.pid", "config"])(
  "I1O 탐침: %s 정리 조건이 달라지면 확인한 원문도 게시하지 않는다",
  async (kind) => {
    const { target, object, admin, command, next, unchanged } = await fixture("sha1", 1)
    const path = join(admin, kind)
    const update = () =>
      writeFileSync(path, kind === "gc.pid" ? "1 host\n" : "[gc]\npruneExpire = now\n")
    const result = await exchange(command, next, update)
    expect(result).toEqual([
      expect.stringMatching(/^READY \d+:\d+$/),
      "PREPARED",
      expect.stringMatching(/^ERROR (conflict|unsupported)$/),
    ])
    unchanged()
    const changed = snapshot(path)
    expect(await exchange(command, next)).toEqual([
      expect.stringMatching(/^ERROR (conflict|unsupported)$/),
    ])
    expect(snapshot(path)).toEqual(changed)
    expect(snapshot(target)).toEqual(object)
    unchanged()
  },
)

for (const format of ["sha1", "sha256"] as const) {
  test.each([undefined, 1])(
    "I1O 탐침: " + format + " 새 원문 또는 %s일 된 원문은 정리와 게시 뒤에도 그대로 읽힌다",
    async (days) => {
      const { root, oid, target, object, command, next, published } = await fixture(format, days)
      const result = await exchange(command, next, () => {
        expect(prune(root)).toBe("")
        expect(snapshot(target)).toEqual(object)
      })
      published(result)
      expect(await run(oracle(root), ["cat-file", "blob", oid])).toEqual(work)
      expect(prune(root)).toBe("")
      expect(snapshot(target)).toEqual(object)
      expect(await run(oracle(root), ["cat-file", "blob", oid])).toEqual(work)
    },
    20000,
  )
}
