import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import type { Scope } from "../shared/session"
import { openDatabase } from "./database"
import { NotificationStore } from "./notifications/store"
import { Projects } from "./projects"
import { Requests } from "./requests"
import { SessionIndex } from "./session-index"
import { idle } from "./updates/startup"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-requests-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  onTestFinished(() => {
    if (db.isOpen) db.close()
  })
  const projects = new Projects(db)
  const { projectId, workspaceId } = projects.accept(projects.candidate(dir).candidateId)
  const index = new SessionIndex(db)
  function session(): Scope {
    const { sessionId } = index.add(projectId, workspaceId, {
      storeKey: "store",
      ompSessionId: randomUUID(),
      title: "",
    })
    return { projectId, workspaceId, sessionId }
  }
  return { dir, db, index, requests: new Requests(db), s: session(), session }
}

function prompt() {
  return { id: randomUUID(), runId: randomUUID(), kind: "prompt" as const, anchor: "before" }
}

test("R05-AC4·5 Plan은 재시작·일반 전송·다른 모델로 우회하지 못하고 승인한 요청이 접수될 때만 구현으로 바뀐다", () => {
  const { s, index, requests, db, dir } = setup()
  const mode = "always-ask" as const
  const key = { ...s, generation: randomUUID() }
  const intent = {
    id: randomUUID(),
    revision: 2,
    text: "계획\n\n1. 확인",
    model: { provider: "vllm", id: "alpha" },
    mode,
    thinking: undefined,
  }
  const first = { ...prompt(), ...index.saveDraft(s, 0, "계획해 줘") }
  requests.setToolMode(s, "plan")
  requests.prepare(s, first, "plan")
  const blank = requests.ack(s, first.id)
  requests.finish(s, first.runId, "completed", [first.id])
  const input = { ...prompt(), ...blank }
  const proof = requests.approve(key, intent, input.id, blank.revision)
  expect(index.draft(s).body).toBe(intent.text)
  expect(() => requests.setToolMode(s, "implement")).toThrow("denied")
  expect(() => requests.setToolMode(s, undefined)).toThrow("denied")
  const assigned = { ...input, ...index.draft(s) }
  expect(() => requests.prepare(s, assigned, "implement")).toThrow("denied")
  expect(() =>
    requests.prepare(s, assigned, "implement", { ...proof, generation: randomUUID() }),
  ).toThrow("denied")
  expect(() =>
    requests.prepare(s, assigned, "implement", {
      ...proof,
      model: { ...proof.model, id: "gamma" },
    }),
  ).toThrow("denied")
  expect(() => requests.prepare(s, { ...assigned, id: randomUUID() }, "implement", proof)).toThrow(
    "denied",
  )
  db.close()
  using reopened = openDatabase(dir)
  const resumed = new Requests(reopened)
  expect(resumed.tools(s)).toBe("plan")
  resumed.resetApproval(s)
  expect(() => resumed.prepare(s, assigned, "implement", proof)).toThrow("denied")
  expect(resumed.tools(s)).toBe("plan")
  const next = new SessionIndex(reopened)
  expect(next.draft(s).body).toBe(intent.text)
  const cleared = next.saveDraft(s, assigned.revision, "")
  const planRequest = prompt()
  const fresh = resumed.approve(
    { ...s, generation: randomUUID() },
    { ...intent, id: randomUUID() },
    planRequest.id,
    cleared.revision,
  )
  resumed.prepare(s, { ...planRequest, ...next.draft(s) }, "implement", fresh)
  expect(() => resumed.ack(s, planRequest.id, { ...fresh, id: randomUUID() })).toThrow("denied")
  expect(resumed.tools(s)).toBe("plan")
  expect(resumed.ack(s, planRequest.id, fresh).body).toBe("")
  expect(resumed.tools(s)).toBe("implement")
})

test("R05-AC5 승인 후 접수 전에 연결이 끊기면 구현 권한 없이 요청을 보관한다", () => {
  const { db, s, dir, requests, index } = setup()
  const plan = {
    id: randomUUID(),
    revision: 3,
    text: "하나",
    mode: "always-ask" as const,
    model: { id: "alpha", provider: "vllm" },
  }
  const request = prompt()
  requests.setToolMode(s, "plan")
  index.saveDraft(s, 0, "")
  const proof = requests.approve(
    { ...s, generation: randomUUID() },
    plan,
    request.id,
    index.draft(s).revision,
  )
  requests.prepare(s, { ...request, ...index.draft(s) }, "implement", proof)
  db.close()
  using reopened = openDatabase(dir)
  const recovered = new Requests(reopened)
  expect(recovered.interrupted()).toMatchObject([{ sessionId: s.sessionId, runId: request.runId }])
  recovered.finish(s, request.runId, "unknown", [])
  recovered.resetApproval(s)
  expect(recovered.tools(s)).toBe("plan")
  expect(recovered.record(s, request.id)).toMatchObject({ body: plan.text, reason: "unknown" })
  expect(() => recovered.ack(s, request.id, proof)).toThrow("denied")
  expect(recovered.tools(s)).toBe("plan")
  expect(new SessionIndex(reopened).draft(s).body).toBe(plan.text)
})
test("R05-AC4 확인 입력과 도구 이력의 끝 경계는 함께 확정하고 불명·중단에는 보존한다", () => {
  const { s, index, requests, db, session } = setup()
  const proof = { offset: 512, hash: "1".repeat(64) }
  requests.setToolMode(s, "implement")
  const input = { ...prompt(), ...index.saveDraft(s, 0, "확인") }
  requests.prepare(s, input, "implement")
  const blank = requests.ack(s, input.id)
  expect(requests.boundary(s)).toBeUndefined()
  db.exec(
    "CREATE TRIGGER fail_update BEFORE UPDATE OF boundary ON toolSessions BEGIN SELECT RAISE(ABORT,'fails');END",
  )
  expect(() => requests.finish(s, input.runId, "completed", [input.id], proof)).toThrow("fails")
  expect(requests.boundary(s)).toBeUndefined()
  expect(requests.record(s, input.id).body).toBe(input.body)
  db.exec("DROP TRIGGER fail_update")
  requests.finish(s, input.runId, "completed", [input.id], proof)
  expect(requests.boundary(s)).toEqual(proof)
  expect(requests.boundary(session())).toBeUndefined()
  expect(() => requests.record(s, input.id)).toThrow("notFound")
  requests.setToolMode(s, undefined)
  expect(requests.boundary(s)).toEqual(proof)
  const another = { ...prompt(), ...index.saveDraft(s, blank.revision, "중단") }
  requests.prepare(s, another)
  const rejected = { offset: 1024, hash: "2".repeat(64) }
  for (const state of ["unknown", "aborted", "error"] as const)
    expect(() => requests.finish(s, another.runId, state, [another.id], rejected)).toThrow(
      "conflict",
    )
  for (const ids of [[], [input.id], [another.id, another.id]])
    expect(() => requests.finish(s, another.runId, "completed", ids, rejected)).toThrow("conflict")
  requests.finish(s, another.runId, "unknown", [])
  expect(requests.boundary(s)).toEqual(proof)
})

test("R07-AC3 종료와 알림이 함께 확정되며 결과 연결에 실패하면 요청과 진행 중 상태를 모두 보존한다", () => {
  const { db, index, requests, s } = setup()
  const input = { ...prompt(), ...index.saveDraft(s, 0, "요청") }
  requests.prepare(s, input)
  requests.ack(s, input.id)
  const anchor = { startOffset: 300, endOffset: 480, digest: "9".repeat(64) }
  const store = new NotificationStore(db)
  db.exec(
    "CREATE TEMP TRIGGER failed_result BEFORE INSERT ON notificationResult BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  )
  expect(() =>
    requests.finish(s, input.runId, "completed", [input.id], undefined, { anchor }),
  ).toThrow("blocked")
  expect(requests.record(s, input.id).body).toBe("요청")
  expect(db.prepare("SELECT endedAt FROM runs WHERE id=?").get(input.runId)?.endedAt).toBeNull()
  expect(store.inbox().items).toEqual([])
  db.exec("DROP TRIGGER failed_result")
  const event = requests.finish(s, input.runId, "completed", [input.id], undefined, { anchor })
  if (!event) throw new Error("missing completion")
  expect(event).toMatchObject({ sessionId: s.sessionId, runId: input.runId, kind: "completed" })
  expect(store.detail(event.id).anchor).toEqual(anchor)
  expect(() => requests.record(s, input.id)).toThrow("notFound")
  expect(() =>
    requests.finish(s, input.runId, "completed", [input.id], undefined, { anchor }),
  ).toThrow("stale")
  expect(store.inbox().items).toEqual([event])
})

test("R07-AC3 유휴를 확인한 오류와 근거 없는 완료에는 본문을 연결하지 않고 중단은 발행하지 않는다", () => {
  const { db, index, requests, session } = setup()
  const store = new NotificationStore(db)
  for (const state of ["completed", "error", "aborted", "unknown"] as const) {
    const s = session()
    const input = { ...prompt(), ...index.saveDraft(s, 0, "입력") }
    requests.prepare(s, input)
    requests.ack(s, input.id)
    const event = requests.finish(s, input.runId, state, [], undefined, {})
    if (state === "error" || state === "completed") {
      expect(event?.kind).toBe(state)
      expect(event && store.detail(event.id).anchor).toBeNull()
    } else expect(event).toBeUndefined()
  }
  expect(
    store
      .inbox()
      .items.map((item) => item.kind)
      .sort(),
  ).toEqual(["completed", "error"])
})
test("R04-AC6 R17-AC4 종료 기록의 결과 불명은 보존하고 마지막 미확인 입력을 해소한 뒤에만 업데이트한다", () => {
  const { db, index, requests, s, session } = setup()
  const second = session()
  for (const scope of [s, second]) {
    const input = { ...prompt(), ...index.saveDraft(scope, 0, "사용자가 보낸 내용") }
    requests.prepare(scope, input)
    requests.ack(scope, input.id)
    requests.finish(scope, input.runId, "unknown", [])
  }
  expect(idle(db)).toBe(false)
  const first = requests.held(s)[0]
  const last = requests.held(second)[0]
  if (!first || !last) throw Error("복구 입력 누락")
  expect(requests.resolve(s, first.id, "take", 2).body).toBe(first.body)
  expect(idle(db)).toBe(false)
  requests.resolve(second, last.id, "discard", 2)
  expect(idle(db)).toBe(true)
  expect(db.prepare("SELECT state FROM runs").all()).toEqual([
    { state: "unknown" },
    { state: "unknown" },
  ])
  db.exec("UPDATE runs SET endedAt=NULL WHERE rowid=1")
  expect(idle(db)).toBe(false)
})

test("R04-AC6·7 명시적으로 거절된 초안은 직접 다시 보낼 수 있고 미확인·접수·회수 항목은 중복되지 않는다", () => {
  const { index, requests, s } = setup()
  const draft = index.saveDraft(s, 0, "그대로 다시 시도")
  const first = { ...prompt(), ...draft }
  requests.prepare(s, first)
  requests.hold(s, first.id, "rejected")
  requests.finish(s, first.runId, "error", [])
  expect(index.draft(s)).toEqual(draft)
  expect(() => requests.prepare(s, { ...prompt(), ...draft, id: first.id })).toThrow("conflict")
  const retry = { ...prompt(), ...draft }
  requests.prepare(s, retry)
  expect(requests.record(s, first.id)).toMatchObject({ reason: "rejected", ...draft })
  const more = { ...retry, id: randomUUID(), kind: "followUp" as const }
  expect(() => requests.prepare(s, more)).toThrow("conflict")
  requests.hold(s, retry.id, "unknown")
  expect(() => requests.prepare(s, more)).toThrow("conflict")
  requests.hold(s, retry.id, "returned")
  expect(() => requests.prepare(s, more)).toThrow("conflict")
  requests.finish(s, retry.runId, "aborted", [])
  expect(requests.held(s).map((v) => v.reason)).toEqual(["rejected", "returned"])
})
test("R04-AC6 R14 접수 전에 끊겨도 다시 연 DB에서 미종결 실행과 원래 입력·전송 기준을 찾는다", () => {
  const { dir, db, index, requests, s } = setup()
  const draft = index.saveDraft(s, 0, "첫 줄\n  둘째 줄 ")
  const input = { ...prompt(), ...draft }
  requests.prepare(s, input)
  db.close()
  using next = openDatabase(dir)
  const restored = new Requests(next)
  expect(restored.interrupted()).toEqual([{ ...s, runId: input.runId }])
  expect(restored.record(s, input.id)).toEqual({ ...input, reason: "unknown" })
  expect(new SessionIndex(next).draft(s)).toEqual(draft)
})

test("R04-AC1 전송 직전 활성 세션과 저장된 본문·버전이 일치하지 않거나 공백뿐이면 실행을 남기지 않는다", () => {
  const { index, requests, s } = setup()
  const blank = index.saveDraft(s, 0, " \n ")
  expect(() => requests.prepare(s, { ...prompt(), ...blank })).toThrow("invalid")
  const first = { ...prompt(), ...index.saveDraft(s, blank.revision, "같은 입력") }
  const input = { ...prompt(), ...index.saveDraft(s, first.revision, first.body) }
  expect(() => requests.prepare(s, first)).toThrow("stale")
  expect(() => requests.prepare(s, { ...input, body: "대체한 내용" })).toThrow("stale")
  expect(() => requests.prepare({ ...s, workspaceId: randomUUID() }, input)).toThrow("notFound")
  expect(() => requests.prepare({ ...s, projectId: randomUUID() }, input)).toThrow("notFound")
  index.edit({ ...s, action: "archive", revision: 1 })
  expect(() => requests.prepare(s, input)).toThrow("invalid")
  expect(requests.interrupted()).toEqual([])
  expect(index.draft(s)).toEqual({ body: first.body, revision: input.revision })
})

test("R04-AC7 실행과 요청 ID는 재사용하지 않으며 다른 편집 버전의 같은 문장만 같은 실행에 추가한다", () => {
  const { index, requests, s, session } = setup()
  const other = session()
  const input = { ...prompt(), ...index.saveDraft(s, 0, "반복") }
  const queued = { ...input, id: randomUUID(), kind: "steer" as const }
  expect(() => requests.prepare(s, queued)).toThrow("stale")
  requests.prepare(s, input)
  expect(() => requests.prepare(s, queued)).toThrow("conflict")
  const next = index.saveDraft(s, input.revision, input.body)
  expect(() => requests.prepare(s, { ...prompt(), ...next })).toThrow("busy")
  expect(() => requests.prepare(s, { ...queued, ...next, runId: randomUUID() })).toThrow("stale")
  expect(() => requests.prepare(s, { ...queued, ...next, id: input.id })).toThrow("conflict")
  requests.prepare(s, { ...queued, ...next })
  expect(requests.record(s, queued.id)).toEqual({ ...queued, ...next, reason: "unknown" })

  index.saveDraft(other, 0, input.body)
  expect(() => requests.prepare(other, { ...queued, id: randomUUID() })).toThrow("stale")
  expect(() => requests.prepare(other, { ...input, id: randomUUID() })).toThrow("conflict")
  expect(() => requests.prepare(other, { ...input, runId: randomUUID() })).toThrow("conflict")
  expect(requests.interrupted()).toEqual([{ ...s, runId: input.runId }])
  expect(() => requests.record(other, input.id)).toThrow("notFound")
})

test("R04-AC1 접수된 입력만 한 번 비우고 늦은 접수로 같은 문장의 새 편집이나 다른 세션을 지우지 않는다", () => {
  const { index, requests, s, session } = setup()
  const other = session()
  const input = { ...prompt(), ...index.saveDraft(s, 0, "한글") }
  const same = index.saveDraft(other, 0, input.body)
  requests.prepare(s, input)
  expect(() => requests.ack(other, input.id)).toThrow("notFound")
  expect(index.draft(other)).toEqual(same)
  expect(requests.ack(s, input.id)).toEqual({ body: "", revision: 2 })
  expect(requests.ack(s, input.id)).toEqual({ body: "", revision: 2 })
  const queued = {
    ...input,
    id: randomUUID(),
    kind: "followUp" as const,
    ...index.saveDraft(s, 2, "다음"),
  }
  requests.prepare(s, queued)
  const edited = index.saveDraft(s, queued.revision, queued.body)
  expect(requests.ack(s, queued.id)).toEqual(edited)
  expect(index.draft(s)).toEqual(edited)
  expect(requests.record(s, input.id)).toMatchObject(input)
  expect(requests.record(s, queued.id)).toMatchObject(queued)
})

test("R04-AC7 제거·회수·거절은 접수 순서를 보존하고 늦은 접수나 다른 세션의 처리로 바뀌지 않는다", () => {
  const { index, requests, s, session } = setup()
  const other = session()
  const input = { ...prompt(), ...index.saveDraft(s, 0, "처음") }
  requests.prepare(s, input)
  const { runId } = input
  const removed = { id: randomUUID(), runId, kind: "followUp" as const, body: "같은 문장" }
  const returned = { ...removed, id: randomUUID(), kind: "steer" as const }
  const rejected = { ...removed, id: randomUUID(), body: "거절" }
  for (const item of [removed, returned, rejected]) {
    const draft = index.saveDraft(s, index.draft(s).revision, item.body)
    requests.prepare(s, { ...item, ...draft, anchor: input.anchor })
  }
  const parallel = { ...prompt(), ...index.saveDraft(other, 0, "다른 세션") }
  requests.prepare(other, parallel)
  expect(requests.held(s)).toEqual([])
  expect(() => requests.hold(other, removed.id, "removed")).toThrow("notFound")
  requests.hold(s, rejected.id, "rejected")
  requests.hold(s, returned.id, "returned")
  requests.hold(s, removed.id, "removed")
  requests.hold(other, parallel.id, "unknown")
  expect(requests.ack(s, rejected.id)).toEqual({ body: rejected.body, revision: 4 })
  expect(index.draft(s).body).toBe(rejected.body)
  expect(requests.held(s)).toEqual([
    { ...removed, reason: "removed" },
    { ...returned, reason: "returned" },
    { ...rejected, reason: "rejected" },
  ])
  expect(requests.held(other)).toMatchObject([{ id: parallel.id, reason: "unknown" }])
  expect(() => requests.held({ ...s, projectId: randomUUID() })).toThrow("notFound")
})

test("R04-AC6 R14 중단·재시작 후 해당 실행의 검증된 입력만 지우고 미확정·회수·거절과 새 초안은 보존한다", () => {
  const { dir, db, index, requests, s, session } = setup()
  const other = session()
  const parallel = { ...prompt(), ...index.saveDraft(other, 0, "별도 실행") }
  requests.prepare(other, parallel)
  const input = { ...prompt(), ...index.saveDraft(s, 0, "중단") }
  requests.prepare(s, input)
  const reasons = ["removed", "returned", "rejected", "unknown"] as const
  const queue = reasons.map((reason) => {
    const draft = index.saveDraft(s, index.draft(s).revision, "반복")
    const item = { ...input, ...draft, kind: "steer" as const, id: randomUUID() }
    requests.prepare(s, item)
    requests.ack(s, item.id)
    if (reason !== "unknown") requests.hold(s, item.id, reason)
    return { id: item.id, reason }
  })
  const edited = index.saveDraft(s, index.draft(s).revision, "접수 뒤 작성")
  db.close()

  using next = openDatabase(dir)
  const restored = new Requests(next)
  const sessions = new SessionIndex(next)
  expect(() => restored.finish(other, input.runId, "completed", [input.id])).toThrow("stale")
  expect(() =>
    restored.finish({ ...s, projectId: randomUUID() }, input.runId, "completed", []),
  ).toThrow("notFound")
  const queuedIds = queue.map((item) => item.id)
  const verified = [input.id, ...queuedIds.slice(0, 3), parallel.id]
  restored.finish(s, input.runId, "unknown", verified)
  expect(restored.interrupted()).toEqual([{ ...other, runId: parallel.runId }])
  expect(restored.record(other, parallel.id)).toMatchObject(parallel)
  expect(() => restored.record(s, input.id)).toThrow("notFound")
  expect(restored.held(s)).toMatchObject(queue)
  expect(sessions.draft(s)).toEqual(edited)

  const retry = { ...prompt(), ...edited }
  restored.prepare(s, retry)
  expect(() => restored.finish(s, input.runId, "completed", queuedIds)).toThrow("stale")
  restored.finish(s, retry.runId, "aborted", [...queuedIds, retry.id])
  expect(restored.held(s)).toMatchObject(queue)
  expect(sessions.require(s).session.state).toBe("aborted")
  expect(sessions.draft(s)).toEqual(edited)
})

test("R04-AC6 R15 현재 세션이 유휴이고 편집 버전이 같을 때만 한 건을 빈 입력에 가져오거나 폐기한다", () => {
  const { index, requests, s, session } = setup()
  const other = session()
  const parallel = { ...prompt(), ...index.saveDraft(other, 0, "병렬") }
  requests.prepare(other, parallel)
  const input = { ...prompt(), ...index.saveDraft(s, 0, "복구할 문장") }
  requests.prepare(s, input)
  const empty = requests.ack(s, input.id)
  requests.finish(s, input.runId, "unknown", [])
  expect(() => requests.resolve(other, input.id, "discard", 1)).toThrow("busy")
  const retry = { ...prompt(), ...index.saveDraft(s, empty.revision, "새 문장") }
  requests.prepare(s, retry)
  expect(() => requests.resolve(s, input.id, "discard", retry.revision)).toThrow("busy")
  requests.hold(s, retry.id, "rejected")
  requests.finish(s, retry.runId, "error", [])
  expect(() => requests.resolve(s, input.id, "take", retry.revision)).toThrow("conflict")
  expect(index.draft(s).body).toBe(retry.body)
  const cleared = index.saveDraft(s, retry.revision, "")
  expect(() => requests.resolve(s, input.id, "take", empty.revision)).toThrow("stale")
  expect(() => requests.resolve(s, retry.id, "discard", retry.revision)).toThrow("stale")
  expect(() => requests.resolve(s, parallel.id, "discard", cleared.revision)).toThrow("notFound")
  expect(requests.held(s)).toMatchObject([{ id: input.id }, { id: retry.id }])
  const taken = requests.resolve(s, input.id, "take", cleared.revision)
  expect(taken).toEqual({ revision: cleared.revision + 1, body: input.body })
  expect(index.draft(s)).toEqual(taken)
  expect(requests.held(s)).toMatchObject([{ id: retry.id }])
  expect(requests.resolve(s, retry.id, "discard", taken.revision)).toEqual(taken)
  expect(requests.held(s)).toEqual([])
  expect(index.draft(s)).toEqual(taken)
  expect(requests.record(other, parallel.id)).toMatchObject(parallel)
})

test("R04-AC7 불명 뒤 제거가 확인된 요청은 뒤늦은 불명 처리와 종료 대조에도 보존한다", () => {
  const { requests, index, s } = setup()
  const input = { ...prompt(), ...index.saveDraft(s, 0, "반복") }
  requests.prepare(s, input)
  const item = {
    ...input,
    ...index.saveDraft(s, input.revision, input.body),
    id: randomUUID(),
    kind: "steer" as const,
  }
  requests.prepare(s, item)
  requests.hold(s, item.id, "unknown")
  requests.hold(s, item.id, "removed")
  requests.hold(s, item.id, "unknown")
  requests.finish(s, input.runId, "completed", [input.id, item.id])
  expect(requests.held(s)).toMatchObject([{ id: item.id, reason: "removed" }])
})
