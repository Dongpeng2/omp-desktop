import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "./database"
import { Projects } from "./projects"
import { SessionIndex } from "./session-index"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-sessions-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  onTestFinished(() => db.close())
  const projects = new Projects(db)
  function project(name: string) {
    const root = join(dir, name)
    mkdirSync(root)
    return projects.accept(projects.candidate(root).candidateId)
  }
  const a = project("한글 Alpha")
  const b = project("Beta")
  const tree = randomUUID()
  db.prepare(`INSERT INTO workspaces(id, projectId, kind, rootKey, displayPath, identity)
    VALUES (?, ?, 'worktree', 'tree', 'tree', 'tree')`).run(tree, a.projectId)
  return { db, dir, index: new SessionIndex(db), a, b, tree }
}

function original(title = "") {
  return { title, storeKey: "store", ompSessionId: randomUUID() }
}

test("R03-AC4 같은 프로젝트의 다른 작업 위치와 다른 프로젝트·OMP ID로는 선택한 세션을 찾지 못한다", () => {
  const { db, index, a, b, tree } = setup()
  const source = original()
  const session = index.add(a.projectId, tree, source)
  expect(session).toMatchObject({
    projectId: a.projectId,
    workspaceId: tree,
    kind: "worktree",
    title: "",
    state: "idle",
    folder: "active",
    revision: 1,
    pinned: false,
  })
  expect(session.sessionId).not.toBe(source.ompSessionId)
  expect(index.require(session)).toEqual({
    session,
    storeKey: source.storeKey,
    ompSessionId: source.ompSessionId,
  })
  expect(() => index.require({ ...session, workspaceId: a.workspaceId })).toThrow("notFound")
  expect(() => index.require({ ...session, projectId: b.projectId })).toThrow("notFound")
  expect(() => index.require({ ...session, sessionId: source.ompSessionId })).toThrow("notFound")
  expect(() => index.add(b.projectId, tree, original())).toThrow("notFound")
  expect(() => index.add(b.projectId, b.workspaceId, source)).toThrow(/UNIQUE/)
  expect(db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: session.sessionId }])
  expect(db.prepare("SELECT selectedProjectId, selectedSessionId FROM appState").get()).toEqual({
    selectedProjectId: a.projectId,
    selectedSessionId: session.sessionId,
  })
})

test("R03-AC5 제목·프로젝트명 검색은 작업 위치가 비활성화되어도 소유 프로젝트별로 한 번만 표시한다", () => {
  const { index, db, a, b, tree } = setup()
  const local = index.add(a.projectId, a.workspaceId, original("Alpha 100%"))
  const branch = index.add(a.projectId, tree, original("Été 조회"))
  const other = index.add(b.projectId, b.workspaceId, original("Alpha 100%"))
  db.prepare("UPDATE projects SET retiredAt=1, trustedIdentity=NULL WHERE id=?").run(a.projectId)
  db.prepare("UPDATE workspaces SET retiredAt=1 WHERE projectId=?").run(a.projectId)
  expect(index.list(a.projectId, "active", "alpha")).toEqual([branch, local])
  expect(index.list(a.projectId, "active", "Été")).toEqual([branch])
  expect(index.list(undefined, "active", "한글")).toEqual([branch, local])
  expect(index.list(b.projectId, "active", "한글")).toEqual([])
  expect(index.list(undefined, "active", "%")).toEqual(expect.arrayContaining([local, other]))
  expect(index.list(undefined, "active", "%")).toHaveLength(2)
  expect(index.require(branch).session).toEqual(branch)
})

test("R03-AC5 같은 제목에서 선택한 항목만 개명·고정하고 재시작 후에도 이전 revision을 거부한다", () => {
  const { index, a, dir } = setup()
  const first = index.add(a.projectId, a.workspaceId, original("같은 제목"))
  const second = index.add(a.projectId, a.workspaceId, original("같은 제목"))
  const renamed = index.edit({ ...first, action: "rename", title: "확인한 제목" })
  expect(renamed).toEqual({ ...first, title: "확인한 제목", revision: 2 })
  expect(() => index.edit({ ...first, action: "pin", pinned: true })).toThrow("stale")
  const pinned = index.edit({ ...first, revision: 2, action: "pin", pinned: true })
  expect(pinned).toEqual({ ...renamed, pinned: true, revision: 3 })
  using db = openDatabase(dir)
  const reopened = new SessionIndex(db)
  expect(() => reopened.edit({ ...first, revision: 2, action: "rename", title: "오래됨" })).toThrow(
    "stale",
  )
  expect(reopened.list(a.projectId, "active", "")).toEqual([pinned, second])
  expect(reopened.list(a.projectId, "active", "확인한")).toEqual([pinned])
  expect(reopened.edit({ ...first, revision: 3, action: "pin", pinned: false })).toEqual({
    ...renamed,
    revision: 4,
  })
})

test("R03-AC7 다시 연 제목과 최근 선택을 함께 저장하고 검증에 실패하면 이전 선택을 유지한다", () => {
  const { index, a, b, tree, db } = setup()
  const first = index.add(a.projectId, tree, original("이전"))
  const local = index.add(a.projectId, a.workspaceId, original())
  const other = index.add(b.projectId, b.workspaceId, original("유지"))
  const opened = index.selected(first, "실제 제목")
  expect(opened).toEqual({ ...first, title: "실제 제목", revision: 2 })
  expect(() => index.selected({ ...first, workspaceId: a.workspaceId }, "실패")).toThrow("notFound")
  expect(() => index.selected(other, "가".repeat(4097))).toThrow()
  expect(index.require(other).session).toEqual(other)
  expect(index.list(a.projectId, "active", "")).toEqual([opened, local])
  expect(db.prepare("SELECT selectedProjectId, selectedSessionId FROM appState").get()).toEqual({
    selectedProjectId: a.projectId,
    selectedSessionId: first.sessionId,
  })
})

test("R03-AC6 보관함과 휴지통을 구분하고 원본을 확인한 뒤 같은 ID로 복원한다", () => {
  const { index, a, db } = setup()
  const source = original("기록")
  const first = index.add(a.projectId, a.workspaceId, source)
  const second = index.add(a.projectId, a.workspaceId, original("기록"))
  expect(() => index.edit({ ...first, action: "restore" })).toThrow("invalid")
  const archive = index.edit({ ...first, action: "archive" })
  expect(index.list(a.projectId, "active", "")).toEqual([second])
  expect(index.list(a.projectId, "archived", "기록")).toEqual([archive])
  expect(db.prepare("SELECT selectedSessionId FROM appState").get()?.selectedSessionId).toBe(
    second.sessionId,
  )
  expect(() => index.selected(first, "별도 선택")).toThrow("invalid")
  expect(() => index.edit({ ...first, action: "restore" }, "이전")).toThrow("stale")
  const reopened = index.edit({ ...first, revision: 2, action: "restore" }, "새 제목")
  expect(reopened).toEqual({ ...first, revision: 3, title: "새 제목" })
  expect(db.prepare("SELECT selectedSessionId FROM appState").get()?.selectedSessionId).toBe(
    first.sessionId,
  )
  index.edit({ ...first, revision: 3, action: "archive" })
  const deleted = index.edit({ ...first, revision: 4, action: "delete" })
  expect(db.prepare("SELECT selectedSessionId FROM appState").get()?.selectedSessionId).toBeNull()
  expect(index.list(undefined, "archived", "")).toEqual([])
  expect(index.list(undefined, "deleted", "새 제목")).toEqual([deleted])
  expect(() => index.edit({ ...first, revision: 5, action: "archive" })).toThrow("invalid")
  const restored = index.edit({ ...first, revision: 5, action: "restore" }, "")
  expect(restored).toEqual({ ...first, revision: 6, title: "" })
  expect(index.list(a.projectId, "active", "")).toEqual([restored, second])
  expect(index.require(first).ompSessionId).toBe(source.ompSessionId)
})

test("R03-AC4·6 미종결 실행은 완료로 표시하지 않고 승인·답변 대기·종료 확인 중 보관과 삭제를 거부한다", () => {
  const { index, db, a } = setup()
  const session = index.add(a.projectId, a.workspaceId, original())
  db.prepare(
    "INSERT INTO runs(id, sessionId, state, startedAt) VALUES ('run', ?, 'running', 1)",
  ).run(session.sessionId)
  for (const state of ["running", "approval", "question", "completed"]) {
    db.prepare("UPDATE runs SET state = ? WHERE id = 'run'").run(state)
    expect(index.require(session).session.state).toBe("unknown")
    expect(() => index.edit({ ...session, action: "archive" })).toThrow("busy")
    expect(() => index.edit({ ...session, action: "delete" })).toThrow("busy")
  }
  db.exec("UPDATE runs SET endedAt = 2 WHERE id = 'run'")
  for (const state of ["completed", "aborted", "error"]) {
    db.prepare("UPDATE runs SET state = ? WHERE id = 'run'").run(state)
    expect(index.list(a.projectId, "active", "")).toEqual([{ ...session, state }])
  }
  expect(index.edit({ ...session, action: "archive" })?.folder).toBe("archived")
})

test("R14-AC3 대기하던 쓰기가 비운 초안을 되살리거나 다른 세션의 새 입력을 덮어쓰지 않는다", () => {
  const { index, a, b, tree, dir } = setup()
  const first = index.add(a.projectId, a.workspaceId, original())
  const second = index.add(a.projectId, tree, original())
  expect(index.draft(first)).toEqual({ body: "", revision: 0 })
  using db = openDatabase(dir)
  const other = new SessionIndex(db)
  const body = "  작성 중\n\t\u0000끝 "
  expect(index.saveDraft(first, 0, body)).toEqual({ body, revision: 1 })
  expect(() => other.saveDraft(first, 0, "충돌")).toThrow("stale")
  expect(other.draft(first)).toEqual({ body, revision: 1 })
  expect(() => index.draft({ ...first, projectId: b.projectId })).toThrow("notFound")
  expect(() => index.saveDraft({ ...first, workspaceId: tree }, 1, "타 작업")).toThrow("notFound")
  expect(other.draft(second)).toEqual({ body: "", revision: 0 })
  const next = index.saveDraft(second, 0, "  ")
  expect(next).toEqual({ body: "  ", revision: 1 })
  expect(index.saveDraft(first, 1, "")).toEqual({ body: "", revision: 2 })
  expect(() => other.saveDraft(first, 1, body)).toThrow("stale")
  expect(() => other.saveDraft(first, 0, body)).toThrow("stale")
  expect(other.draft(first)).toEqual({ body: "", revision: 2 })
  expect(other.draft(second)).toEqual(next)
})

test("R03-AC9 현재 휴지통 항목만 지우고 미신뢰·비활성 프로젝트의 작업·알림·체크포인트는 보존한다", () => {
  const { index, db, a, b, tree } = setup()
  const first = index.add(a.projectId, tree, original("중복"))
  const second = index.add(a.projectId, tree, original("중복"))
  expect(() => index.edit({ ...first, action: "purge" })).toThrow("invalid")
  index.edit({ ...first, action: "archive" })
  expect(() => index.checkPurge(first, 2)).toThrow("invalid")
  index.edit({ ...first, revision: 2, action: "delete" })
  const other = index.edit({ ...second, action: "delete" })
  const purge = { ...first, revision: 3, action: "purge" } as const
  db.prepare("UPDATE projects SET retiredAt=1, trustedIdentity=NULL WHERE id=?").run(a.projectId)
  db.prepare("UPDATE workspaces SET retiredAt=1 WHERE projectId=?").run(a.projectId)
  db.prepare(
    "INSERT INTO runs(id, sessionId, state, startedAt, endedAt) VALUES ('r', ?, 'completed', 1, 2)",
  ).run(first.sessionId)
  const notificationId = randomUUID()
  db.exec(`INSERT INTO checkpoints(id, runId, state, createdAt) VALUES ('cp', 'r', 'ready', 1);
    INSERT INTO notifications(id, sessionId, runId, kind, createdAt)
      SELECT '${notificationId}', sessionId, id, 'completed', 2 FROM runs WHERE id = 'r';`)
  expect(() => index.edit({ ...purge, projectId: b.projectId })).toThrow("notFound")
  expect(() => index.checkPurge(first, 2)).toThrow("stale")
  expect(() => index.edit({ ...purge, revision: 2 })).toThrow("stale")
  index.checkPurge(first, 3)
  expect(index.list(undefined, "deleted", "")).toHaveLength(2)
  expect(index.edit(purge)).toBeUndefined()
  expect(index.list(undefined, "deleted", "중복")).toEqual([other])
  expect(() => index.require(first)).toThrow("notFound")
  expect(() => index.saveDraft(first, 0, "지연 도착")).toThrow("notFound")
  expect(
    db
      .prepare(`SELECT s.id FROM sessions s JOIN runs r ON r.sessionId = s.id
    JOIN notifications n ON n.runId = r.id JOIN checkpoints c ON c.runId = r.id
    WHERE n.id = ? AND c.id = 'cp'`)
      .get(notificationId)?.id,
  ).toBe(first.sessionId)
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([])
})

test("R03-AC6·9 확인 후 생긴 미종결 실행과 파일별 미완료 복원을 이동·삭제 직전 재검사한다", () => {
  const { index, dir, a } = setup()
  const first = index.add(a.projectId, a.workspaceId, original())
  const second = index.add(a.projectId, a.workspaceId, original())
  index.edit({ ...first, action: "delete" })
  const purge = { ...first, revision: 2, action: "purge" } as const
  index.checkPurge(first, 2)
  using db = openDatabase(dir)
  db.prepare("INSERT INTO runs(id, sessionId, state, startedAt) VALUES ('r', ?, 'pending', 1)").run(
    first.sessionId,
  )
  db.prepare(
    "INSERT INTO runs(id, sessionId, state, startedAt, endedAt) VALUES ('later', ?, 'completed', 2, 3)",
  ).run(first.sessionId)
  expect(() => index.edit(purge)).toThrow("busy")
  db.exec(`UPDATE runs SET state='completed', endedAt=3 WHERE id='r';
    INSERT INTO checkpoints(id, runId, state, createdAt) VALUES ('cp', 'r', 'ready', 1);
    INSERT INTO restores VALUES ('restore', 'cp', 'pending');
    INSERT INTO restoreItems VALUES ('restore', 'file', 'before', 'a', 'b', 'pending');`)
  expect(() => index.checkPurge(first, 2)).toThrow("busy")
  expect(index.edit({ ...second, action: "archive" })?.folder).toBe("archived")
  db.exec("UPDATE restores SET state='completed'")
  expect(() => index.edit(purge)).toThrow("busy")
  db.exec("UPDATE restoreItems SET state='applied'")
  index.edit({ ...first, revision: 2, action: "restore" })
  db.exec("UPDATE restores SET state='pending'")
  expect(() => index.edit({ ...first, revision: 3, action: "archive" })).toThrow("busy")
  expect(() => index.edit({ ...first, revision: 3, action: "delete" })).toThrow("busy")
  db.exec("UPDATE restores SET state='completed'")
  index.edit({ ...first, revision: 3, action: "delete" })
  expect(index.edit({ ...purge, revision: 4 })).toBeUndefined()
  expect(db.prepare("SELECT state FROM restoreItems").get()?.state).toBe("applied")
})

test("R10-AC4 중단된 저장을 확인하기 전에는 복구 진입점인 휴지통 항목을 지울 수 없다", () => {
  const { index, a, db } = setup()
  const first = index.add(a.projectId, a.workspaceId, original())
  index.edit({ ...first, action: "delete" })
  db.prepare(
    "INSERT INTO runs(id,sessionId,state,startedAt,endedAt) VALUES ('r',?,'unknown',1,2)",
  ).run(first.sessionId)
  db.exec("INSERT INTO checkpoints(id,runId,state,createdAt) VALUES ('c','r','interrupted',2)")
  db.prepare(`INSERT INTO mutations (
    id,sessionId,workspaceId,kind,checkpointId,runId,toolCallId,generation,ordinal,relativePath,rootIdentity,parentIdentity,indexRef,
    preRef,expectedRef,intent,stagedName,detachedName,state,createdAt)
    VALUES ('op',?,?,'ai-write','c','r','tool','g',0,'a.txt','4:1','4:1','index','before','after','{}','stage','held','detached',3)`).run(
    first.sessionId,
    a.workspaceId,
  )
  const purge = { ...first, revision: 2, action: "purge" } as const
  expect(() => index.edit(purge)).toThrow("busy")
  expect(index.require(first).session.folder).toBe("deleted")
  db.exec("UPDATE mutations SET state='cancelled' WHERE id='op'")
  expect(index.edit(purge)).toBeUndefined()
  expect(db.prepare("SELECT preRef FROM mutations").get()?.preRef).toBe("before")
})

test("R04-AC6 회수한 입력이 남으면 영구 삭제를 막고, 끝난 작업은 현 세션의 미결 상태로 오인하지 않는다", () => {
  const { index, a, db } = setup()
  const session = index.add(a.projectId, a.workspaceId, original())
  db.prepare(
    "INSERT INTO runs(id,sessionId,state,startedAt,endedAt) VALUES('r',?,'unknown',1,2)",
  ).run(session.sessionId)
  db.prepare(`INSERT INTO requests(id,sessionId,runId,kind,revision,body,anchor,reason)
    VALUES('q',?,'r','followUp',3,'회수한 내용','anchor','returned')`).run(session.sessionId)
  index.edit({ ...session, action: "delete" })
  expect(() => index.checkPurge(session, 2)).toThrow("conflict")
  expect(index.require(session).session.folder).toBe("deleted")
  db.exec("DELETE FROM requests WHERE id='q'")
  expect(index.edit({ ...session, revision: 2, action: "purge" })).toBeUndefined()
})
test("R03-AC9 영구 삭제는 비운 현재 입력만 무시하고 공백·빈 편집본·미확정 입력이 있으면 중단한다", () => {
  const { index, a, db } = setup()
  const first = index.add(a.projectId, a.workspaceId, original())
  const second = index.add(a.projectId, a.workspaceId, original())
  index.saveDraft(second, 0, "다른 세션")
  index.saveDraft(first, 0, " ")
  index.edit({ ...first, action: "delete" })
  const purge = { ...first, revision: 2, action: "purge" } as const
  expect(() => index.checkPurge(first, 2)).toThrow("conflict")
  expect(index.draft(first)).toEqual({ body: " ", revision: 1 })
  index.saveDraft(first, 1, "")
  index.checkPurge(first, 2)
  for (const [kind, key] of [
    ["editor", "input"],
    ["composer", "held"],
  ] as const) {
    db.prepare(`INSERT INTO recovery(sessionId, kind, itemKey, revision, body, updatedAt)
      VALUES (?, ?, ?, 1, '', 1)`).run(first.sessionId, kind, key)
    expect(() => index.edit(purge)).toThrow("conflict")
    expect(index.require(first).session.folder).toBe("deleted")
    db.prepare("DELETE FROM recovery WHERE sessionId=? AND kind=? AND itemKey=?").run(
      first.sessionId,
      kind,
      key,
    )
  }
  expect(index.edit(purge)).toBeUndefined()
  expect(index.draft(second)).toEqual({ body: "다른 세션", revision: 1 })
  expect(
    db.prepare("SELECT revision FROM recovery WHERE sessionId=?").get(first.sessionId)?.revision,
  ).toBe(2)
})

test("R14-AC3 SQLite에서 그대로 복원할 수 없는 입력을 저장 성공으로 알리지 않는다", () => {
  const { index, a } = setup()
  const first = index.add(a.projectId, a.workspaceId, original())
  index.saveDraft(first, 0, "초안")
  expect(() => index.saveDraft(first, 1, "\uD800")).toThrow("invalid")
  expect(index.draft(first)).toEqual({ body: "초안", revision: 1 })
})
