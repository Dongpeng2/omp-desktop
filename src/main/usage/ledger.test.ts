import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { Ledger } from "./ledger"
import type { Measurement } from "./measurement"

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-usage-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  onTestFinished(() => {
    if (db.isOpen) db.close()
  })
  db.exec(`INSERT INTO projects(id, rootKey, displayPath, name, trustedIdentity, sortOrder)
      VALUES ('p', 'root', 'Root', '작업', 'volume:file', 1);
    INSERT INTO workspaces(id, projectId, kind, rootKey, displayPath, identity)
      VALUES ('w', 'p', 'local', 'root', 'Root', 'volume:file');
    INSERT INTO sessions VALUES ('s', 'w'), ('other', 'w');
    INSERT INTO sessionIndex(sessionId, storeKey, ompSessionId, title, pinned, sortOrder, lastOpenedAt)
      VALUES ('s', 'first', 'external', '첫째', 0, 1, 100), ('other', 'second', 'external', '둘째', 0, 2, 100);`)
  return { dir, db, ledger: new Ledger(db) }
}

const first = { offset: 6082, hash: "a".repeat(64) }
const next = { offset: 6480, hash: "b".repeat(64) }
const row: Measurement = {
  sourceKey: "1".repeat(64),
  rowHash: "2".repeat(64),
  measuredAt: 101,
  provider: "vllm",
  model: "alpha",
  api: "openai-completions",
  outcome: "aborted",
  input: 440,
  output: 25,
  cacheRead: 10,
  cacheWrite: 0,
  cost: 0.001065,
  currency: null,
}
const missing: Measurement = {
  sourceKey: "3".repeat(64),
  rowHash: "4".repeat(64),
  measuredAt: 102,
  provider: null,
  model: null,
  api: null,
  outcome: "unknown",
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  cost: null,
  currency: null,
}

const check = () => {}

test("R07-AC2 재조회와 재시작 뒤에도 세션마다 검증한 원본의 측정 근거와 확인 시각을 한 번만 보존한다", () => {
  const { dir, db, ledger } = fixture()
  expect(ledger.cursor("s")).toBeUndefined()
  ledger.commit("s", undefined, first, 200, [row], check)
  ledger.commit("other", undefined, next, 201, [{ ...row, outcome: "error" }], check)
  ledger.commit("s", first, next, 202, [row, missing], check)
  ledger.commit("s", next, next, 203, [row, missing], check)
  db.close()

  using saved = openDatabase(dir)
  const restored = new Ledger(saved)
  expect(restored.cursor("s")).toEqual(next)
  expect(restored.entries("s")).toEqual([row, missing])
  expect(restored.entries("other")).toEqual([{ ...row, outcome: "error" }])
  expect(
    saved
      .prepare(`SELECT readAt, costReason FROM usage JOIN usageCursor USING(sessionId)
    WHERE sessionId='s' ORDER BY measuredAt`)
      .all(),
  ).toEqual([
    { readAt: 203, costReason: "currency" },
    { readAt: 203, costReason: "unavailable" },
  ])
})

test("R07-AC2 뒤늦은 읽기·축소·접두부 충돌·중복·기존 측정 변경은 확인 시각과 합계에 반영하지 않는다", () => {
  const { dir, db, ledger } = fixture()
  using other = openDatabase(dir)
  const concurrent = new Ledger(other)
  const before = concurrent.cursor("s")
  ledger.commit("s", undefined, first, 200, [row], check)
  expect(() => concurrent.commit("s", before, next, 201, [row, missing], check)).toThrow("stale")
  expect(() => ledger.commit("s", first, next, 199, [row, missing], check)).toThrow("stale")
  for (const candidate of [
    { ...next, offset: 5000 },
    { ...next, offset: first.offset },
    { ...next, hash: first.hash },
  ]) {
    expect(() => ledger.commit("s", first, candidate, 201, [row], check)).toThrow("conflict")
  }
  expect(() => ledger.commit("s", first, first, 201, [row, missing], check)).toThrow("conflict")
  for (const rows of [
    [missing],
    [row, missing, missing],
    [row, { ...missing, rowHash: row.rowHash }],
    [missing, { ...row, rowHash: "5".repeat(64) }],
    [missing, { ...row, input: 441 }],
    [missing, { ...row, outcome: "error" as const }],
    [missing, { ...row, provider: null }],
    [missing, { ...row, currency: "USD" }],
  ]) {
    expect(() => ledger.commit("s", first, next, 201, rows, check)).toThrow("conflict")
  }
  let checks = 0
  expect(() =>
    ledger.commit("s", first, next, 201, [row, missing], () => {
      if (++checks === 2) throw new DesktopError("stale")
    }),
  ).toThrow("stale")
  expect(concurrent.cursor("s")).toEqual(first)
  expect(concurrent.entries("s")).toEqual([row])
  expect(db.prepare("SELECT readAt FROM usageCursor").get()?.readAt).toBe(200)
})

test.each([
  "UPDATE projects SET trustedIdentity=NULL",
  "UPDATE projects SET trustedIdentity='different'",
  "UPDATE projects SET retiredAt=201",
  "UPDATE workspaces SET retiredAt=201",
  "UPDATE sessionIndex SET deletedAt=201",
  "DELETE FROM sessionIndex",
])("R07-AC2 접근을 잃으면 마지막 측정은 보존하되 조회와 변경은 거부한다: %s", (revoke) => {
  const { db, ledger } = fixture()
  ledger.commit("s", undefined, first, 200, [row], check)
  db.exec(revoke)
  expect(() => ledger.commit("s", first, next, 201, [row, missing], check)).toThrow("stale")
  expect(() => ledger.commit("other", undefined, first, 202, [row], check)).toThrow("stale")
  expect(() => ledger.cursor("s")).toThrow("stale")
  expect(() => ledger.entries("s")).toThrow("stale")
  expect(
    db
      .prepare(`SELECT sessionId, readAt, inputTokens FROM usage
    JOIN usageCursor USING(sessionId)`)
      .all(),
  ).toEqual([{ sessionId: "s", readAt: 200, inputTokens: 440 }])
})

test("R07-AC2 구 측정 키와 충돌하면 다른 행까지 되돌리고 확인된 행만 집계한다", () => {
  const { db, ledger } = fixture()
  db.prepare(
    "INSERT INTO usage(sessionId, sourceKey, measuredAt, inputTokens) VALUES ('s', ?, 100, 99)",
  ).run(row.sourceKey)
  expect(ledger.entries("s")).toEqual([])
  expect(() => ledger.commit("s", undefined, first, 200, [missing, row], check)).toThrow("conflict")
  expect(ledger.cursor("s")).toBeUndefined()
  ledger.commit("s", undefined, next, 201, [missing], check)
  expect(ledger.entries("s")).toEqual([missing])
  expect(db.prepare("SELECT inputTokens FROM usage WHERE rowHash IS NULL").get()?.inputTokens).toBe(
    99,
  )
})

test("R07-AC2 검증 경계에서 잘못된 해시·시간·숫자·출처를 거부한다", () => {
  const { db, ledger } = fixture()
  for (const invalid of [
    { input: -1 },
    { cacheWrite: 0.25 },
    { output: Number.MAX_SAFE_INTEGER },
    { cost: Number.NaN },
    { cost: Number.POSITIVE_INFINITY },
    { measuredAt: -1 },
    { sourceKey: "raw" },
    { rowHash: "" },
    { provider: "not/a/provider" },
    { currency: "unknown" },
  ]) {
    expect(() =>
      ledger.commit("s", undefined, first, 200, [{ ...row, ...invalid }], check),
    ).toThrow("invalid")
  }
  expect(() => ledger.commit("s", undefined, first, -1, [row], check)).toThrow("invalid")
  expect(() => ledger.commit("s", undefined, { ...first, hash: "" }, 200, [row], check)).toThrow(
    "invalid",
  )
  expect(() => ledger.commit("s", undefined, { ...first, offset: 1.1 }, 200, [row], check)).toThrow(
    "invalid",
  )
  expect(ledger.cursor("s")).toBeUndefined()
  ledger.commit("s", undefined, first, 200, [row], check)
  db.exec("UPDATE usage SET sourceKey='legacy'")
  expect(() => ledger.entries("s")).toThrow("invalid")
})
