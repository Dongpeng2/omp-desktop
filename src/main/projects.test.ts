import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "./database"
import { Projects } from "./projects"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-projects-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, "한글 Project")
  mkdirSync(root)
  const db = openDatabase(dir)
  onTestFinished(() => db.close())
  return { dir, root, db, projects: new Projects(db) }
}

test("R02-AC5 후보 선택·취소는 신뢰를 만들지 않고 한 번의 승인으로만 Local을 연결한다", () => {
  const { projects, root } = setup()
  const dismissed = projects.candidate(root)
  expect(dismissed.known).toBeUndefined()
  expect(projects.list()).toEqual([])
  projects.cancel(dismissed.candidateId)
  expect(() => projects.accept(dismissed.candidateId)).toThrow("stale")
  expect(projects.list()).toEqual([])
  const candidate = projects.candidate(root)
  const accepted = projects.accept(candidate.candidateId)
  expect(accepted).toMatchObject({
    displayPath: candidate.displayPath,
    name: "한글 Project",
    trusted: true,
    mode: "always-ask",
    revision: 1,
  })
  expect(projects.require(accepted.projectId, accepted.workspaceId)).toEqual(accepted)
  expect(() => projects.accept(candidate.candidateId)).toThrow("stale")
  expect(projects.list()).toEqual([accepted])
  expect(readdirSync(root)).toEqual([])
})

test("R02-AC5 대화상자 표시 후 폴더 또는 정션 목적지가 바뀌면 승인을 소비하고 거절한다", () => {
  const { dir, root, projects } = setup()
  const first = projects.candidate(root)
  const old = join(dir, "old")
  renameSync(root, old)
  mkdirSync(root)
  expect(() => projects.accept(first.candidateId)).toThrow("stale")
  const alias = join(dir, "alias")
  symlinkSync(old, alias, "junction")
  const next = projects.candidate(alias)
  unlinkSync(alias)
  symlinkSync(root, alias, "junction")
  expect(() => projects.accept(next.candidateId)).toThrow("stale")
  unlinkSync(alias)
  symlinkSync(old, alias, "junction")
  expect(() => projects.accept(next.candidateId)).toThrow("stale")
  expect(projects.list()).toEqual([])
})

test("R03-AC1 같은 실제 폴더는 재실행 후 정션으로 열어도 기존 Local을 유지한다", () => {
  const { dir, root, projects } = setup()
  const alias = join(dir, "alias")
  symlinkSync(root, alias, "junction")
  const pending = projects.candidate(alias)
  const original = projects.accept(projects.candidate(root).candidateId)
  expect(() => projects.accept(pending.candidateId)).toThrow("stale")
  using db = openDatabase(dir)
  const restarted = new Projects(db)
  const selected = restarted.candidate(alias)
  expect(selected.known).toEqual(original)
  expect(restarted.accept(selected.candidateId)).toEqual(original)
  expect(restarted.list()).toEqual([original])
})

test("R02-AC6 프로젝트별 권한과 개정 번호를 분리하고 다른 Local이나 오래된 승인을 거부한다", () => {
  const { dir, root, projects } = setup()
  const other = join(dir, "other")
  mkdirSync(other)
  const first = projects.accept(projects.candidate(root).candidateId)
  const second = projects.accept(projects.candidate(other).candidateId)
  expect(() => projects.require(first.projectId, second.workspaceId)).toThrow("denied")
  const pending = projects.candidate(root)
  const changed = projects.permission(first.projectId, first.revision, "write")
  expect(changed).toEqual({ ...first, mode: "write", revision: 2 })
  expect(() => projects.permission(first.projectId, first.revision, "yolo")).toThrow("stale")
  expect(() => projects.accept(pending.candidateId)).toThrow("stale")
  using db = openDatabase(dir)
  const restarted = new Projects(db)
  expect(restarted.require(first.projectId)).toEqual(changed)
  expect(restarted.require(second.projectId)).toEqual(second)
  expect(restarted.candidate(root).known).toEqual(changed)
})

test("R02-AC5/6 철회는 기존 승인을 무효화하고 재신뢰 후에도 높은 권한은 복원하지 않는다", () => {
  const { dir, root, projects } = setup()
  const first = projects.accept(projects.candidate(root).candidateId)
  const { projectId, revision } = projects.permission(first.projectId, first.revision, "yolo")
  expect(() => projects.revoke(projectId, first.revision)).toThrow("stale")
  const pending = projects.candidate(root)
  projects.revoke(projectId, revision)
  expect(() => projects.accept(pending.candidateId)).toThrow("stale")
  using db = openDatabase(dir)
  const restarted = new Projects(db)
  const revoked = { ...first, trusted: false, revision: revision + 1 }
  expect(restarted.list()).toEqual([revoked])
  expect(() => restarted.require(projectId)).toThrow("denied")
  expect(() => restarted.permission(projectId, revoked.revision, "write")).toThrow("denied")
  const selected = restarted.candidate(root)
  expect(selected.known).toEqual(revoked)
  expect(restarted.accept(selected.candidateId)).toEqual({
    ...first,
    revision: revoked.revision + 1,
  })
})

test("R02-AC5 · R03-AC1 교체된 경로는 별도 신뢰와 기본 권한을 쓰며 옛 세션·초안을 넘겨받지 않는다", () => {
  const { db, dir, root, projects } = setup()
  const original = projects.accept(projects.candidate(root).candidateId)
  const old = projects.permission(original.projectId, original.revision, "yolo")
  db.prepare("INSERT INTO sessions(id, workspaceId) VALUES('s', ?)").run(old.workspaceId)
  db.exec(`INSERT INTO recovery(sessionId, kind, itemKey, revision, body, updatedAt)
    VALUES('s', 'composer', '', 1, 'draft', 1)`)
  renameSync(root, join(dir, "old"))
  expect(projects.list()).toEqual([{ ...old, trusted: false }])
  mkdirSync(root)
  expect(() => projects.require(old.projectId, old.workspaceId)).toThrow("denied")
  expect(() => projects.permission(old.projectId, old.revision, "write")).toThrow("denied")
  const dismissed = projects.candidate(root)
  expect(dismissed.known).toBeUndefined()
  projects.cancel(dismissed.candidateId)
  expect(projects.list()).toEqual([{ ...old, trusted: false }])
  const replacement = projects.accept(projects.candidate(root).candidateId)
  expect(replacement.projectId).not.toBe(old.projectId)
  expect(replacement.workspaceId).not.toBe(old.workspaceId)
  expect(replacement.mode).toBe("always-ask")
  expect(projects.list()).toEqual([replacement])
  expect(() => projects.require(old.projectId)).toThrow("notFound")
  expect(
    db
      .prepare(`SELECT w.projectId, s.workspaceId, r.body FROM sessions s
    JOIN workspaces w ON s.workspaceId = w.id JOIN recovery r ON r.sessionId = s.id
    WHERE s.id = 's' AND w.retiredAt IS NOT NULL`)
      .get(),
  ).toEqual({
    projectId: old.projectId,
    workspaceId: old.workspaceId,
    body: "draft",
  })
})
