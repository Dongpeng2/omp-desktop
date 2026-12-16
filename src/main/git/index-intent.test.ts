import { spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { expect, test } from "vitest"
import { bindIndexLock, confirmIndexIntent, indexIntent } from "./index-intent"

const original = Buffer.alloc(64, 3)
const candidate = Buffer.alloc(64, 7)
const approved = {
  id: randomUUID(),
  action: "stage",
  rootIdentity: "42:1",
  adminIdentity: "42:2",
  scopeSha256: hash("sha256", "선택 범위·참조·작업 파일"),
  originalIdentity: "42:3",
  originalSha256: hash("sha256", original),
  candidateSha256: hash("sha256", candidate),
  mtime: "133444736000000001",
}
const current = { ...approved, kind: "ordinary", status: "approved" }
const before = {
  identity: approved.originalIdentity,
  bytes: original,
  mtime: approved.mtime,
  lockIdentity: null,
}
const after = { ...before, identity: "42:4", bytes: candidate }
const bound = { ...approved, lockIdentity: after.identity }

test("잠금 정체는 최초 한 번만 묶고 남은 잠금은 같은 ID라도 소유를 추정하지 않는다", () => {
  const initial = indexIntent(approved, current)
  expect(bindIndexLock(initial, current, after.identity)).toEqual(bound)
  for (const identity of [before.identity, "43:4", "42:04", null])
    expect(bindIndexLock(initial, current, identity)).toBeNull()
  for (const lockIdentity of [after.identity, "42:5"]) {
    expect(bindIndexLock(bound, current, lockIdentity)).toBeNull()
    expect(confirmIndexIntent(bound, current, { ...before, lockIdentity })).toEqual({
      index: "original",
      lock: "unverified",
    })
  }
})

test("응답 없이 게시해도 사전 기록한 잠금 ID·후보 바이트·수정 시각이 모두 맞아야 한다", () => {
  expect(confirmIndexIntent(bound, current, after)).toEqual({ index: "candidate", lock: "absent" })
  for (const change of [
    { identity: "42:5" },
    { identity: before.identity },
    { bytes: original },
    { mtime: "133444736000000000" },
    { lockIdentity: after.identity },
    { lockIdentity: "42:5" },
  ]) {
    expect(confirmIndexIntent(bound, current, { ...after, ...change }).index).toBe("unverified")
  }
  expect(confirmIndexIntent(indexIntent(approved, current), current, after).index).toBe(
    "unverified",
  )
})

test("원본과 바이트가 같은 외부 파일이나 100ns 차이의 인덱스를 미적용으로 오인하지 않는다", () => {
  const unstage = { ...current, action: "unstage" }
  const row = indexIntent({ ...approved, action: "unstage" }, unstage)
  expect(confirmIndexIntent(row, unstage, before)).toEqual({ index: "original", lock: "absent" })
  for (const change of [
    { identity: "42:4" },
    { bytes: candidate },
    { mtime: "133444736000000002" },
  ]) {
    expect(confirmIndexIntent(row, unstage, { ...before, ...change }).index).toBe("unverified")
  }
})

test("잠금 ID를 원본이나 디렉터리로 재사용하거나 볼륨을 벗어나면 후보로 인정하지 않는다", () => {
  for (const identity of [before.identity, approved.adminIdentity, approved.rootIdentity, "43:4"]) {
    const row = { ...approved, lockIdentity: identity }
    expect(confirmIndexIntent(row, current, { ...after, identity }).index).toBe("unverified")
  }
})

test("승인이 오래됐거나 취소·변경되면 새 의도와 중단 뒤 판정을 모두 거부한다", () => {
  for (const change of [
    { status: "cancelled" },
    { status: "stale" },
    { kind: "linked" },
    { id: randomUUID() },
    { action: "unstage" },
    { rootIdentity: "42:6" },
    { adminIdentity: "42:7" },
    { scopeSha256: hash("sha256", "다른 작업 파일") },
    { candidateSha256: hash("sha256", "다른 후보") },
  ]) {
    const changed = { ...current, ...change }
    expect(indexIntent(approved, changed)).toBeNull()
    expect(bindIndexLock(indexIntent(approved, current), changed, after.identity)).toBeNull()
    expect(confirmIndexIntent(bound, changed, after).index).toBe("unverified")
  }
})

test("해시가 맞아도 인덱스 최소 길이에 못 미치거나 공유된 관측 바이트는 신뢰하지 않는다", () => {
  for (const bytes of [Buffer.alloc(31), Buffer.from(new SharedArrayBuffer(64))]) {
    const originalSha256 = hash("sha256", bytes)
    const row = { ...bound, originalSha256 }
    const scope = { ...current, originalSha256 }
    expect(confirmIndexIntent(row, scope, { ...before, bytes }).index).toBe("unverified")
  }
})

test("불완전하거나 형식이 틀린 근거·무변경 후보·경로와 원문은 기록하지 않는다", () => {
  for (const change of [
    { id: "" },
    { action: "revert" },
    { rootIdentity: approved.adminIdentity },
    { adminIdentity: "43:2" },
    { originalIdentity: "042:3" },
    { originalIdentity: "42:0" },
    { originalIdentity: "42:18446744073709551616" },
    { mtime: Number(approved.mtime) },
    { mtime: "9223372036854775808" },
    { scopeSha256: null },
    { originalSha256: approved.originalSha256.toUpperCase() },
    { candidateSha256: approved.originalSha256 },
    { path: "file" },
    { text: "원문" },
  ]) {
    const request = { ...approved, ...change }
    const fresh = { ...current, ...change }
    expect(indexIntent(request, fresh)).toBeNull()
    const saved = { ...request, lockIdentity: after.identity }
    expect(confirmIndexIntent(saved, fresh, after).index).toBe("unverified")
  }
  for (const missing of [undefined, null, {}, approved, { ...bound, lockIdentity: "invalid" }])
    expect(confirmIndexIntent(missing, current, before).index).toBe("unverified")
  for (const missing of [
    undefined,
    null,
    {},
    { ...before, bytes: undefined },
    { ...before, lockIdentity: undefined },
    { ...before, lockIdentity: before.identity },
  ])
    expect(confirmIndexIntent(bound, current, missing).index).toBe("unverified")
})

// SQLite 작성 부모만 별도 프로세스다. 인덱스와 잠금은 시험 메모리에만 있다.
const writer = `
import { DatabaseSync } from "node:sqlite"
import { createInterface } from "node:readline"
import assert from "node:assert/strict"
import { indexIntent, bindIndexLock } from ${JSON.stringify(new URL("./index-intent.ts", import.meta.url).href)}
const lines = createInterface({input:process.stdin})[Symbol.asyncIterator]()
console.log("BOOT")
assert.equal((await lines.next()).value, "START")
const [approval, current, bytes] = JSON.parse(process.argv[1])
const db = new DatabaseSync("intent.db")
db.exec(\`PRAGMA synchronous=FULL;
  CREATE TABLE intents(data TEXT NOT NULL) STRICT;
  CREATE UNIQUE INDEX approval ON intents(json_extract(data,'$.id'));
  CREATE UNIQUE INDEX ownership ON intents(json_extract(data,'$.lockIdentity'));\`)
const row = indexIntent(approval, current)
assert(row)
const saved = JSON.stringify(row)
db.prepare("INSERT INTO intents VALUES(?)").run(saved)
console.log("CREATE")
const bound = bindIndexLock(row, current, (await lines.next()).value)
assert(bound)
const update = db.prepare("UPDATE OR IGNORE intents SET data=? WHERE data=?")
if (update.run(JSON.stringify(bound), saved).changes !== 1) process.exit(2)
console.log("DATA " + bytes)
assert.equal((await lines.next()).value, "PREPARED")
console.log("GO")
assert.equal((await lines.next()).value, "PUBLISHED")
db.close()
process.exit(0)
`

function reopen(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db
      .prepare("SELECT data FROM intents WHERE json_extract(data,'$.id')=?")
      .get(approved.id)
    return JSON.parse(String(row?.data))
  } finally {
    db.close()
  }
}

test.each(["created", "received", "prepared", "interrupted", "published", "reused"])(
  "SQLite: %s 시점 부모 종료 뒤 DB를 다시 열어 의도·잠금 기록과 합성 인덱스를 대조한다",
  { timeout: 20000 },
  async (step) => {
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-index-intent-"))
    const path = join(home, "intent.db")
    const args = JSON.stringify([approved, current, candidate.toString("hex")])
    const parent = spawn(process.execPath, ["--input-type=module", "-e", writer, args], {
      cwd: home,
      env: { SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home },
      windowsHide: true,
    })
    function stop() {
      // 신호 전달이 실패해도 다음 입력을 기다리는 작성자를 남기지 않는다.
      parent.stdin.destroy()
      parent.kill()
    }
    let stage = "준비"
    let deadline = performance.now() + 8000
    let guard = AbortSignal.timeout(8000)
    guard.addEventListener("abort", stop, { once: true })
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      parent.once("close", (code, signal) => resolve([code, signal]))
    })
    let childError: Error | undefined
    parent.on("error", (error) => {
      childError ??= error
    })
    const lines = createInterface({ input: parent.stdout })[Symbol.asyncIterator]()
    try {
      const boot = await lines.next()
      expect(guard.aborted || performance.now() >= deadline, "작성자 준비 기한 초과").toBe(false)
      expect(boot.value).toBe("BOOT")
      guard.removeEventListener("abort", stop)
      stage = "본문"
      deadline = performance.now() + 4000
      guard = AbortSignal.timeout(4000)
      guard.addEventListener("abort", stop, { once: true })
      parent.stdin.write("START\n")
      expect((await lines.next()).value).toBe("CREATE")
      expect(reopen(path)).toStrictEqual({ ...approved, lockIdentity: null })
      const lock = { identity: after.identity, bytes: Buffer.alloc(0), mtime: "" }
      let index = before
      if (step === "reused") {
        const other = new DatabaseSync(path)
        try {
          other
            .prepare("INSERT INTO intents VALUES(?)")
            .run(JSON.stringify({ ...bound, id: randomUUID() }))
        } finally {
          other.close()
        }
      }
      if (step !== "created") {
        parent.stdin.write(`${lock.identity}\n`)
        const data = await lines.next()
        if (step === "reused") {
          expect(data.done).toBe(true)
          expect(await closed).toEqual([2, null])
          expect(reopen(path)).toStrictEqual({ ...approved, lockIdentity: null })
          return
        }
        if (data.done) throw new Error("데이터 수신 전 종료")
        expect(data.value).toMatch(/^DATA [0-9a-f]+$/)
        expect(reopen(path)).toStrictEqual(bound)
        lock.bytes = Buffer.from(data.value.slice(5), "hex")
        expect(lock.bytes).toEqual(candidate)
        if (step !== "received") {
          lock.mtime = before.mtime
          parent.stdin.write("PREPARED\n")
          expect((await lines.next()).value).toBe("GO")
          if (step !== "prepared") index = { ...lock, lockIdentity: null }
        }
      }
      if (step === "published") parent.stdin.write("PUBLISHED\n")
      else expect(parent.kill()).toBe(true)
      expect(await closed).toEqual(step === "published" ? [0, null] : [null, "SIGTERM"])
      const saved = reopen(path)
      expect(saved).toStrictEqual(step === "created" ? { ...approved, lockIdentity: null } : bound)
      const observed = index === before ? { ...index, lockIdentity: lock.identity } : index
      expect(confirmIndexIntent(saved, current, observed)).toEqual(
        step === "interrupted" || step === "published"
          ? { index: "candidate", lock: "absent" }
          : { index: "original", lock: "unverified" },
      )
    } finally {
      guard.removeEventListener("abort", stop)
      const late = guard.aborted || performance.now() >= deadline
      if (parent.exitCode === null && !parent.signalCode) stop()
      await closed
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
      expect(childError).toBeUndefined()
      // 중단 예정인 사례도 감시 만료에 의한 SIGTERM으로 통과할 수 없다.
      expect(late, `작성자 ${stage} 기한 초과`).toBe(false)
    }
  },
)
