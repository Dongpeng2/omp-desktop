import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { openDatabase, transaction } from "../database"
import { Projects } from "../projects"
import { SessionIndex } from "../session-index"
import { NotificationStore } from "./store"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-inbox-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  onTestFinished(() => db.close())
  const projects = new Projects(db)
  const { projectId, workspaceId } = projects.accept(projects.candidate(dir).candidateId)
  const index = new SessionIndex(db)
  function start() {
    const { sessionId } = index.add(projectId, workspaceId, {
      storeKey: "original",
      ompSessionId: randomUUID(),
      title: "동일한 제목",
    })
    const runId = randomUUID()
    db.prepare("INSERT INTO runs(id,sessionId,state,startedAt) VALUES (?,?,'running',1)").run(
      runId,
      sessionId,
    )
    return { sessionId, runId }
  }
  const store = new NotificationStore(db)
  const event = { ...start(), kind: "question" as const, targetKey: randomUUID() }
  return { db, projectId, workspaceId, start, store, event, project: basename(dir) }
}

test("R07-AC3 같은 질문을 한 번만 발행하고 알림함에는 출처와 종류만 남긴다", () => {
  const { db, projectId, workspaceId, store, event, project } = setup()
  const item = transaction(db, () => store.insert(event))
  expect(item).toEqual({
    id: expect.any(String),
    projectId,
    workspaceId,
    sessionId: event.sessionId,
    runId: event.runId,
    kind: "question",
    createdAt: expect.any(Number),
    readAt: null,
    availability: "active",
    title: "동일한 제목",
    project,
  })
  expect(transaction(db, () => store.insert(event))).toBeUndefined()
  expect(new NotificationStore(db).inbox()).toEqual({ items: [item], unread: 1 })
})

test("R07-AC3 진행 중인 소유 실행의 트랜잭션에서만 요청을 기록하고 함께 취소한다", () => {
  const { db, store, start, event } = setup()
  const other = start()
  const approval = { ...event, kind: "approval" as const }
  expect(() => store.insert(approval)).toThrow()
  expect(() => transaction(db, () => store.insert({ ...approval, runId: other.runId }))).toThrow(
    "stale",
  )
  expect(() =>
    transaction(db, () => {
      store.insert(approval)
      throw Error("rollback")
    }),
  ).toThrow("rollback")
  expect(store.inbox()).toEqual({ items: [], unread: 0 })
  expect(transaction(db, () => store.insert(approval))).toMatchObject({ kind: "approval" })
  expect(() => transaction(db, () => store.insert({ ...approval, ...other }))).toThrow()
  expect(() => transaction(db, () => store.insert(event))).toThrow()
  for (const [state, endedAt] of [
    ["unknown", null],
    ["running", 3],
    ["completed", 3],
  ] as const) {
    db.prepare("UPDATE runs SET state=?, endedAt=? WHERE id=?").run(state, endedAt, event.runId)
    expect(() =>
      transaction(db, () => store.insert({ ...event, targetKey: randomUUID() })),
    ).toThrow()
  }
  expect(store.inbox().unread).toBe(1)
})

test("R07-AC3 종료한 실행의 상태와 종료 시각이 일치할 때만 오류 또는 완료를 한 번 기록한다", () => {
  const { db, store, event, start } = setup()
  const { sessionId, runId } = event
  const failure = { sessionId, runId, kind: "error" as const, endedAt: 12 }
  const save = () => transaction(db, () => store.insert(failure))
  const settle = db.prepare("UPDATE runs SET state=?, endedAt=? WHERE id=?")
  expect(save).toThrow()
  for (const state of ["unknown", "aborted", "completed"]) {
    settle.run(state, 12, runId)
    expect(save).toThrow()
  }
  settle.run("error", 11, runId)
  expect(save).toThrow()
  settle.run("error", 12, runId)
  const extra = { ...failure, targetKey: randomUUID() }
  expect(() => transaction(db, () => store.insert(extra))).toThrow()
  expect(save()).toMatchObject({ runId, kind: "error", createdAt: 12 })
  expect(save()).toBeUndefined()
  settle.run("completed", 12, runId)
  expect(() => transaction(db, () => store.insert({ ...failure, kind: "completed" }))).toThrow()
  const second = start()
  settle.run("completed", 14, second.runId)
  const completed = { ...second, kind: "completed" as const, endedAt: 14 }
  expect(transaction(db, () => store.insert(completed))).toMatchObject({ ...second, createdAt: 14 })
  expect(store.inbox().unread).toBe(2)
})

test("R07-AC4 요청 표와 검증한 완료 근거는 해당 알림의 상세에서만 찾는다", () => {
  const { db, store, event } = setup()
  const question = transaction(db, () => store.insert(event))
  if (!question) throw Error("질문 누락")
  const anchor = { startOffset: 11, endOffset: 120, digest: "a".repeat(64) }
  const { sessionId, runId, targetKey } = event
  const completed = { sessionId, runId, kind: "completed" as const, endedAt: 25, anchor }
  const finish = (result: typeof anchor) =>
    transaction(db, () => {
      db.prepare("UPDATE runs SET state='completed', endedAt=25 WHERE id=?").run(runId)
      return store.insert({ ...completed, anchor: result })
    })
  expect(() => finish({ ...anchor, endOffset: 10 })).toThrow()
  expect(() => finish({ ...anchor, digest: "x".repeat(64) })).toThrow()
  expect(() =>
    transaction(db, () => {
      db.prepare("UPDATE runs SET state='error', endedAt=25 WHERE id=?").run(runId)
      const error = { ...completed, kind: "error" as const }
      store.insert(error)
    }),
  ).toThrow()
  const saved = finish(anchor)
  if (!saved) throw Error("완료 누락")
  expect(finish(anchor)).toBeUndefined()
  expect(() => finish({ ...anchor, startOffset: 1 })).toThrow()
  expect(store.detail(question.id)).toEqual({ ...question, targetKey, anchor: null })
  expect(store.detail(saved.id)).toEqual({ ...saved, targetKey: null, anchor })
  expect(() => store.detail(targetKey)).toThrow("notFound")
  expect(store.inbox().items).toEqual([question, saved])
  expect(saved).not.toHaveProperty("anchor")
})

test("R07-AC3 같은 시각도 ID 역순으로 이어 보고 이후 수신은 기존 페이지에 끼어들지 않는다", () => {
  const { db, store, event } = setup()
  using now = vi.spyOn(Date, "now").mockReturnValue(10)
  function add() {
    const saved = transaction(db, () => store.insert({ ...event, targetKey: randomUUID() }))
    if (!saved) throw Error("질문 누락")
    return saved
  }
  const same = [add(), add(), add()].sort((a, b) => (a.id < b.id ? 1 : -1))
  now.mockReturnValue(9)
  const older = add()
  const first = store.inbox(undefined, 2)
  expect(first).toEqual({ items: same.slice(0, 2), unread: 4, nextCursor: same[1]?.id })
  now.mockReturnValue(11)
  add()
  expect(store.inbox(first.nextCursor, 2)).toEqual({ items: [same[2], older], unread: 5 })
  expect(() => store.inbox(randomUUID())).toThrow("notFound")
  expect(() => store.inbox(undefined, -1)).toThrow()
})

test("R07-AC4 신뢰·보관·삭제를 다시 확인하고 색인을 잃어도 동명 세션으로 바꾸지 않는다", () => {
  const { db, projectId, workspaceId, store, event, start } = setup()
  const saved = transaction(db, () => store.insert(event))
  if (!saved) throw Error("질문 누락")
  db.prepare("UPDATE runs SET state='aborted',endedAt=5 WHERE id=?").run(event.runId)
  start()
  db.exec("UPDATE projects SET trustedIdentity='changed'")
  expect(store.detail(saved.id).availability).toBe("untrusted")
  db.exec("UPDATE projects SET trustedIdentity=NULL")
  expect(store.inbox().items[0]?.availability).toBe("untrusted")
  db.exec("UPDATE projects SET trustedIdentity=(SELECT identity FROM workspaces), retiredAt=10")
  expect(store.detail(saved.id).availability).toBe("retired")
  db.exec("UPDATE projects SET retiredAt=NULL; UPDATE workspaces SET retiredAt=10")
  expect(store.detail(saved.id).availability).toBe("retired")
  db.exec("UPDATE workspaces SET retiredAt=NULL")
  const index = new SessionIndex(db)
  const scope = { projectId, workspaceId, sessionId: event.sessionId }
  index.edit({ ...scope, revision: 1, action: "archive" })
  expect(store.detail(saved.id).availability).toBe("archived")
  index.edit({ ...scope, revision: 2, action: "delete" })
  expect(store.detail(saved.id).availability).toBe("deleted")
  index.edit({ ...scope, revision: 3, action: "purge" })
  expect(store.detail(saved.id)).toMatchObject({ ...scope, availability: "missing" })
  expect(store.inbox()).toEqual({
    items: [{ ...saved, title: null, availability: "missing" }],
    unread: 1,
  })
})

test("R07-AC4 표시 확인 전에는 읽지 않고 시계가 되돌아가도 해당 알림만 한 번 읽는다", () => {
  const { db, store, event } = setup()
  using now = vi.spyOn(Date, "now").mockReturnValue(30)
  const first = transaction(db, () => store.insert(event))
  if (!first) throw Error("질문 누락")
  transaction(db, () => store.insert({ ...event, targetKey: randomUUID() }))
  expect(store.detail(first.id).readAt).toBeNull()
  expect(() => store.acknowledge(event.targetKey)).toThrow("notFound")
  expect(store.inbox().unread).toBe(2)
  now.mockReturnValue(20)
  store.acknowledge(first.id)
  now.mockReturnValue(40)
  store.acknowledge(first.id)
  expect(store.detail(first.id).readAt).toBe(30)
  expect(store.inbox().unread).toBe(1)
})

test("R07-AC3 색인에서 제거된 실행의 뒤늦은 종료는 새 알림이 아니다", () => {
  const { db, store, event, projectId, workspaceId } = setup()
  const { sessionId, runId } = event
  const scope = { projectId, workspaceId, sessionId }
  db.prepare("UPDATE runs SET state='completed', endedAt=5 WHERE id=?").run(runId)
  const index = new SessionIndex(db)
  index.edit({ ...scope, action: "delete", revision: 1 })
  index.edit({ ...scope, action: "purge", revision: 2 })
  const receipt = { sessionId, runId, kind: "completed" as const, endedAt: 5 }
  expect(() => transaction(db, () => store.insert(receipt))).toThrow("stale")
  expect(store.inbox().unread).toBe(0)
})
