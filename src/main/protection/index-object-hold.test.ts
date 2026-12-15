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
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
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
  fault?: "freshened" | "after-time" | "after-index",
) {
  const child = spawn(helper, [], {
    cwd: base,
    windowsHide: true,
    timeout: 15000,
    env: { SystemRoot: process.env.SystemRoot, TEMP: base, TMP: base, INDEX_PROBE_FAULT: fault },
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
      if (line === "PREPARED" || line === "TIMESTAMPED" || line === "INDEXED") {
        if (line !== "PREPARED" || (fault !== "after-time" && fault !== "after-index"))
          await prepared?.()
        child.stdin.write("GO\n")
      }
    }
    expect(await closed).toEqual([
      fault === "freshened" ? 91 : result.at(-1) === "DONE" ? 0 : 1,
      null,
    ])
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
  function published(result: string[], expected = object) {
    const { id, bytes, mtimeNs } = snapshot(index)
    expect(result).toEqual([`READY ${id}`, "PREPARED", `PUBLISHED ${id}`, "DONE"])
    expect(bytes).toEqual(next)
    expect(mtimeNs).toBe(before.mtimeNs)
    expect(readdirSync(admin)).not.toContain("index.lock")
    expect(snapshot(target)).toEqual(expected)
    expect(readFileSync(path)).toEqual(work)
  }
  return { command, root, admin, objects, fan, target, object, oid, next, unchanged, published }
}

function freshen(fields: (string | number)[], object: ReturnType<typeof snapshot>) {
  return [...fields.with(0, "O1F"), "REUSED", String(object.mtimeNs / 100n + 116444736000000000n)]
}

async function receipted(format: "sha1" | "sha256") {
  const sample = await fixture(format, 22)
  const { command, object, target, unchanged } = sample
  const result = await exchange(freshen(command, object), Buffer.alloc(0), unchanged)
  const saved = snapshot(target)
  const stamp = String(saved.mtimeNs / 100n + 116444736000000000n)
  expect(result).toEqual(["PREPARED", `FRESHENED ${stamp}`, "DONE"])
  expect(saved).toEqual({ ...object, mtimeNs: saved.mtimeNs })
  expect(saved.mtimeNs).toBeGreaterThan(object.mtimeNs)
  unchanged()
  const fields = [...command.with(0, "I1F").with(1, randomUUID()), "REUSED", stamp]
  return { ...sample, fields, saved, stamp }
}

test.each(["sha1", "sha256"] as const)(
  "I1F: %s 보관 수령증과 일치하는 읽기 전용 원문으로 인덱스를 게시한다",
  async (format) => {
    const { fields, next, published, saved, target } = await receipted(format)
    published(await exchange(fields, next), saved)
    expect(lstatSync(target).mode & 0o777).toBe(0o444)
  },
)

test("I1F: 수령증 누락·잘못된 형식·다른 원문이나 설정은 잠금 전에 거절한다", async () => {
  const { fields, next, target, root, stamp, saved, unchanged } = await receipted("sha1")
  for (const request of [
    fields.slice(0, 22),
    fields.slice(0, 23),
    [...fields, "0"],
    fields.with(22, "CREATED"),
    fields.with(23, "0"),
    fields.with(23, `0${fields[23]}`),
    fields.with(23, "-1"),
    fields.with(23, "9223372036854775808"),
  ]) {
    expect(await exchange(request, next)).toEqual(["ERROR invalid"])
    unchanged()
  }
  const otherId = directory(root)
  const otherHash = hash("sha256", work)
  for (const request of [
    fields.with(23, String(BigInt(stamp) - 1n)),
    fields.with(18, otherId),
    fields.with(19, otherHash),
    fields.with(20, otherId),
    fields.with(21, otherHash),
  ]) {
    expect(await exchange(request, next)).toEqual(["ERROR conflict"])
    unchanged()
  }
  expect(snapshot(target)).toEqual(saved)
}, 15000)

test.each([-1, 2, 22])("I1F: 수령증과 같아도 %i일 된 시각은 거절한다", async (days) => {
  const { target, object, command, next, unchanged } = await fixture("sha256", days)
  const fields = freshen(command, object).with(0, "I1F")
  expect(await exchange(fields, next)).toEqual(["ERROR unsupported"])
  expect(snapshot(target)).toEqual(object)
  unchanged()
})

test.each(["삭제", "교체", "읽기 전용 해제", "gc.pid", "config.lock", "객체 이름"] as const)(
  "I1F: 보관 뒤 %s 변화가 있으면 잠금을 만들지 않는다",
  async (change) => {
    const { fields, next, target, admin, unchanged, oid, saved } = await receipted("sha1")
    if (change === "삭제") unlinkSync(target)
    if (change === "교체") {
      renameSync(target, target + ".old")
      copyFileSync(target + ".old", target)
      expect(snapshot(target).id).not.toBe(saved.id)
    }
    if (change === "읽기 전용 해제") chmodSync(target, 0o600)
    if (change === "gc.pid" || change === "config.lock") writeFileSync(join(admin, change), "1")
    if (change === "객체 이름") {
      const other = oid.slice(0, -1) + (oid.endsWith("0") ? "1" : "0")
      fields[16] = other
      renameSync(target, join(dirname(target), other.slice(2)))
    }
    expect(await exchange(fields, next)).toEqual(["ERROR conflict"])
    unchanged()
    if (change === "삭제" || change === "객체 이름")
      expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
    if (change === "교체") expect(snapshot(target + ".old")).toEqual(saved)
  },
)

test.each(["시각", "읽기 전용 해제", "삭제", "교체", "링크", "gc.pid", "config.lock", "config"])(
  "I1F: 준비 뒤 %s 변경을 막지 않고 게시 전에 감지한다",
  async (change) => {
    const { fields, next, target, saved, unchanged, admin } = await receipted("sha256")
    const other = target + ".other"
    const result = await exchange(fields, next, () => {
      expect(readdirSync(admin)).toContain("index.lock")
      if (change === "시각") {
        const stamp = Math.floor(Date.now() / 1000) - 60
        utimesSync(target, stamp, stamp)
      }
      if (change === "읽기 전용 해제") {
        chmodSync(target, 0o600)
        expect(() => writeFileSync(target, "외부")).toThrow()
      }
      if (change === "삭제") unlinkSync(target)
      if (change === "교체") {
        renameSync(target, other)
        copyFileSync(other, target)
      }
      if (change === "링크") linkSync(target, other)
      if (change === "gc.pid" || change === "config.lock" || change === "config")
        writeFileSync(join(admin, change), "외부")
    })
    expect(result).toEqual([expect.stringMatching(/^READY \d+:\d+$/), "PREPARED", "ERROR conflict"])
    unchanged()
    if (change === "삭제") expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
    else if (change === "교체") expect(snapshot(other)).toEqual(saved)
    else expect(readFileSync(target)).toEqual(saved.bytes)
  },
)

test.each(["교체", "삭제", "gc.pid"] as const)(
  "I1F: 게시 직후 %s 변화는 미확인으로 남기고 인덱스를 되돌리지 않는다",
  async (change) => {
    const { fields, next, target, saved, admin, root } = await receipted("sha256")
    const other = target + ".moved"
    const result = await exchange(
      fields,
      next,
      () => {
        if (change === "교체") {
          renameSync(target, other)
          copyFileSync(other, target)
        }
        if (change === "삭제") unlinkSync(target)
        if (change === "gc.pid") writeFileSync(join(admin, change), "1")
      },
      probe,
      "after-index",
    )
    const index = snapshot(join(admin, "index"))
    expect(result).toEqual([`READY ${index.id}`, "PREPARED", "INDEXED", "ERROR unverified"])
    expect(index.bytes).toEqual(next)
    expect(readdirSync(admin)).not.toContain("index.lock")
    expect(readFileSync(join(root, "edit"))).toEqual(work)
    if (change === "교체") {
      expect(snapshot(other)).toEqual(saved)
      expect(snapshot(target).id).not.toBe(saved.id)
    }
    if (change === "삭제") expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
    if (change === "gc.pid") expect(snapshot(target)).toEqual(saved)
  },
)

test.each(["sha1", "sha256"] as const)(
  "O1F: %s 동일한 읽기 전용 원문의 수정 시각만 갱신한다",
  async (format) => {
    const { command, object, root, oid, target, unchanged } = await fixture(format, 21)
    const permissions = () =>
      execFileSync(join(process.env.SystemRoot as string, "System32", "icacls.exe"), [target], {
        cwd: base,
        windowsHide: true,
      })
    const acl = permissions()
    const before = Date.now()
    const result = await exchange(freshen(command, object), Buffer.alloc(0), unchanged)
    const after = snapshot(target)
    expect(result).toEqual([
      "PREPARED",
      "FRESHENED " + String(after.mtimeNs / 100n + 116444736000000000n),
      "DONE",
    ])
    expect(after).toEqual({ ...object, mtimeNs: after.mtimeNs })
    expect(after.mtimeNs).toBeGreaterThanOrEqual(BigInt(before - 20) * 1000000n)
    expect(after.mtimeNs).toBeLessThanOrEqual(BigInt(Date.now() + 20) * 1000000n)
    expect(permissions()).toEqual(acl)
    expect(lstatSync(target).mode & 0o777).toBe(0o444)
    unchanged()
    expect(prune(root)).not.toContain(oid)
    expect(snapshot(target)).toEqual(after)
    unchanged()
  },
)
for (const format of ["sha1", "sha256"] as const) {
  test.each(["미래 시각", "바뀐 만료 조건", "압축본 교체", "시각 쓰기 거절"] as const)(
    "O1F: " + format + " %s에서는 원문 시각을 그대로 둔다",
    async (reason) => {
      const { command, target, object, admin, unchanged } = await fixture(
        format,
        reason === "미래 시각" ? -1 : 21,
      )
      const fields = freshen(command, object)
      if (reason === "바뀐 만료 조건")
        writeFileSync(join(admin, "config"), "[gc]\npruneExpire = 1.hour.ago\n")
      if (reason === "압축본 교체") fields[19] = hash("sha256", work)
      const denied = reason === "시각 쓰기 거절"
      const acl = (...args: string[]) =>
        execFileSync(
          join(process.env.SystemRoot as string, "System32", "icacls.exe"),
          [target, ...args],
          { cwd: base, windowsHide: true },
        )
      try {
        const answers = await exchange(fields, Buffer.alloc(0), () => {
          if (denied) acl("/deny", "*S-1-1-0:(WA)")
        })
        expect(answers).toEqual([
          ...(denied ? ["PREPARED"] : []),
          reason === "미래 시각" ? "ERROR unsupported" : "ERROR conflict",
        ])
        expect(snapshot(target)).toEqual(object)
        expect(lstatSync(target).mode & 0o777).toBe(0o444)
        unchanged()
      } finally {
        if (denied) acl("/remove:d", "*S-1-1-0")
      }
    },
  )
  test.each([
    "gc.pid",
    "config.lock",
    "index.lock",
    "시각",
    "생성",
    "속성",
    "권한",
    "링크",
    "추가 스트림",
    "삭제",
    "교체",
    "자동 정리",
  ] as const)(
    "O1F: " + format + " 재확인 중 %s 변화에 수정 시각과 인덱스를 적용하지 않는다",
    async (change) => {
      const { command, object, target, unchanged, admin, root, oid, next } = await fixture(
        format,
        21,
      )
      const fields = freshen(command, object)
      const other = target + ".other"
      if (change === "시각") fields[23] = String(BigInt(fields[23] as string) + 1n)
      if (change === "생성") fields[22] = "CREATED"
      if (change === "추가 스트림") {
        chmodSync(target, 0o600)
        writeFileSync(target + ":memo", "held")
        chmodSync(target, 0o444)
      }
      let observed = false
      const before = snapshot(target)
      const status = await exchange(fields, Buffer.alloc(0), () => {
        observed = true
        if (change === "gc.pid" || change === "config.lock" || change === "index.lock")
          writeFileSync(join(admin, change), "other")
        if (change === "속성") chmodSync(target, 0o600)
        if (change === "권한")
          execFileSync(
            join(process.env.SystemRoot as string, "System32", "icacls.exe"),
            [target, "/inheritance:d"],
            { cwd: base, windowsHide: true },
          )
        if (change === "링크") linkSync(target, other)
        if (change === "삭제") unlinkSync(target)
        if (change === "교체") {
          renameSync(target, other)
          copyFileSync(other, target)
        }
        if (change === "자동 정리") expect(prune(root)).toContain(oid)
      })
      const beforePrepare = change === "시각" || change === "생성" || change === "추가 스트림"
      expect(observed).toBe(!beforePrepare)
      const error =
        change === "생성"
          ? "invalid"
          : ["권한", "추가 스트림"].includes(change)
            ? "unsupported"
            : "conflict"
      expect(status).toEqual([...(observed ? ["PREPARED"] : []), "ERROR " + error])
      if (change === "index.lock") {
        expect(readFileSync(join(admin, change), "utf8")).toBe("other")
        unlinkSync(join(admin, change))
      }
      unchanged()
      if (change === "삭제" || change === "자동 정리") {
        expect(readdirSync(dirname(target))).not.toContain(basename(target))
        expect(await exchange(command, next)).toEqual(["ERROR conflict"])
        unchanged()
      } else if (change === "교체") {
        expect(snapshot(other)).toEqual(object)
        expect(snapshot(target).id).not.toBe(object.id)
      } else {
        expect(snapshot(target)).toEqual({ ...before, nlink: change === "링크" ? 2n : 1n })
        if (change === "추가 스트림") expect(readFileSync(target + ":memo", "utf8")).toBe("held")
      }
    },
  )
  test(
    "O1F: " +
      format +
      " 갱신 뒤 이름이 바뀐 경우 확인되지 않은 시각을 남기고 원본을 다시 쓰지 않는다",
    async () => {
      const { command, object, target, unchanged } = await fixture(format, 21)
      const other = target + ".moved"
      const result = await exchange(
        freshen(command, object),
        Buffer.alloc(0),
        () => renameSync(target, other),
        probe,
        "after-time",
      )
      expect(result).toEqual(["PREPARED", "TIMESTAMPED", "ERROR unverified"])
      expect(readdirSync(dirname(target))).not.toContain(basename(target))
      const saved = snapshot(other)
      expect(saved.mtimeNs).toBeGreaterThan(object.mtimeNs)
      expect(saved).toEqual({ ...object, mtimeNs: saved.mtimeNs })
      unchanged()
    },
  )
  test(
    "O1F: " + format + " 수정 직후에도 중단한 갱신을 게시로 해석하거나 되돌리지 않는다",
    async () => {
      const { command, object, unchanged, target } = await fixture(format, 21)
      const fields = freshen(command, object)
      const intent = join(base, String(fields[1]) + ".intent")
      writeFileSync(intent, JSON.stringify(fields), { flush: true, flag: "wx" })
      expect(await exchange(fields, Buffer.alloc(0), unchanged, probe, "freshened")).toEqual([
        "PREPARED",
      ])
      const after = snapshot(target)
      expect(after.mtimeNs).toBeGreaterThan(object.mtimeNs)
      expect(after).toEqual({ ...object, mtimeNs: after.mtimeNs })
      expect(lstatSync(target).mode & 0o777).toBe(0o444)
      expect(JSON.parse(readFileSync(intent, "utf8"))).toEqual(fields)
      unchanged()
      expect(await exchange(fields, Buffer.alloc(0))).toEqual(["ERROR conflict"])
      expect(snapshot(target)).toEqual(after)
      unchanged()
    },
  )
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

test("I1O·I1F 탐침: 필드 경계와 제품 도우미의 거절을 구별한다", async () => {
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
  const timed = freshen(command, object)
  for (const fields of [...forms, command, timed, timed.with(0, "I1F")])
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
