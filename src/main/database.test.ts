import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase, transaction } from "./database"

function directory() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-db-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const project = `
  INSERT INTO projects(id, rootKey, displayPath, name, trustedIdentity, approvalMode, sortOrder)
    VALUES('p', 'root', 'Root', '작업', 'volume:file', 'always-ask', 3);
  INSERT INTO workspaces(id, projectId, kind, rootKey, displayPath, identity)
    VALUES('w', 'p', 'local', 'root', 'Root', 'volume:file');
  INSERT INTO sessions(id, workspaceId) VALUES('s', 'w');
  INSERT INTO sessionIndex(sessionId, storeKey, ompSessionId, title, pinned, sortOrder, lastOpenedAt)
    VALUES('s', 'store', 'external', '제목', 1, 2, 100);
`
test("R08-AC3 미저장본은 같은 물리 폴더의 같은 파일을 중복 선점하지 않고 소유 작업 위치에서만 복구한다", () => {
  const dir = directory()
  const sealed = Buffer.of(17, 240, 99)
  {
    using db = openDatabase(dir)
    db.exec(project)
    const save = db.prepare(
      "INSERT INTO editorDrafts VALUES(?, ?, 'volume:file', ?, 'SRC/A.TXT', 'fingerprint', ?, ?, 411)",
    )
    expect(() => save.run("draft", "w", "src/A.txt", 0, sealed)).toThrow(/CHECK/)
    expect(() => save.run("draft", "other", "src/A.txt", 1, sealed)).toThrow(/FOREIGN KEY/)
    save.run("draft", "w", "src/A.txt", 1, sealed)
    expect(() => save.run("other", "w", "src/a.txt", 1, sealed)).toThrow(/UNIQUE/)
  }
  using restored = openDatabase(dir)
  expect(
    restored
      .prepare(
        "SELECT draftId,relativePath,revision,ciphertext FROM editorDrafts WHERE workspaceId='w'",
      )
      .all(),
  ).toEqual([
    {
      draftId: "draft",
      relativePath: "src/A.txt",
      revision: 1,
      ciphertext: new Uint8Array(sealed),
    },
  ])
})

test("R15-AC1 · R14-AC3 재시작 후 프로젝트, 세션 색인, 사용량, 알림과 복구 상태를 유지한다", () => {
  const dir = directory()
  using db = openDatabase(dir)
  transaction(db, () =>
    db.exec(`${project}
    INSERT INTO runs(id, sessionId, state, startedAt) VALUES('r', 's', 'running', 101);
    INSERT INTO recovery(sessionId, kind, itemKey, revision, body, updatedAt)
      VALUES('s', 'composer', 'draft', 4, '초안', 102);
    INSERT INTO usage(sessionId, sourceKey, measuredAt, outputTokens) VALUES('s', 'r', 103, 9);
    INSERT INTO notifications(id, sessionId, runId, kind, createdAt)
      VALUES('n', 's', 'r', 'question', 104);
    UPDATE appState SET cleanExit=0, selectedProjectId='p', selectedSessionId='s', openItems='["s"]',
      runtimePath='runtime', runtimeIdentity='build';
  `),
  )
  db.close()

  using reopened = openDatabase(dir)
  expect(
    reopened
      .prepare(`
    SELECT name, p.sortOrder AS projectOrder, i.title, i.pinned, i.sortOrder, u.outputTokens,
      u.cost, n.kind, r.state, d.body, a.cleanExit, a.openItems, a.runtimePath, a.runtimeIdentity
    FROM appState a JOIN projects p ON a.selectedProjectId=p.id
    JOIN workspaces w ON w.projectId=p.id JOIN sessions s ON s.workspaceId=w.id AND s.id=a.selectedSessionId
    JOIN sessionIndex i ON i.sessionId=s.id JOIN usage u ON u.sessionId=s.id
    JOIN notifications n ON n.sessionId=s.id JOIN runs r ON n.runId=r.id
    JOIN recovery d ON d.sessionId=s.id WHERE a.id=1 AND i.title LIKE '%제목%'
  `)
      .get(),
  ).toEqual({
    name: "작업",
    projectOrder: 3,
    title: "제목",
    pinned: 1,
    sortOrder: 2,
    outputTokens: 9,
    cost: null,
    kind: "question",
    state: "running",
    body: "초안",
    cleanExit: 0,
    openItems: '["s"]',
    runtimePath: "runtime",
    runtimeIdentity: "build",
  })
})

function expectProtected(dir: string, failure?: RegExp) {
  const file = join(dir, "desktop.sqlite")
  const original = readFileSync(file)
  expect(() => openDatabase(dir).close()).toThrow(failure)
  expect(readFileSync(file).equals(original)).toBe(true)
}

test.each([
  ["미확인 빈 파일", ""],
  ["손상된 헤더", "not a database"],
  ["소유자 미상의 버전 0", "CREATE TABLE other(id TEXT); INSERT INTO other VALUES('saved');"],
  ["버전만 같은 다른 DB", "PRAGMA user_version=2; CREATE TABLE appState(id INTEGER);"],
  ["미래 버전", "PRAGMA user_version=999; CREATE TABLE other(id TEXT);"],
])("R15-AC1 %s 원본을 초기화하거나 쓰기용으로 열지 않는다", (_, content) => {
  const dir = directory()
  const file = join(dir, "desktop.sqlite")
  if (content.endsWith(";")) {
    using db = new DatabaseSync(file)
    db.exec(content)
  } else {
    writeFileSync(file, content)
  }
  expectProtected(dir)
})

test.each([
  ["외래 키 위반", "PRAGMA foreign_keys=OFF; INSERT INTO sessions VALUES('orphan', 'unknown');"],
  ["복구 상태 소실", "DELETE FROM appState;"],
  ["신뢰 제약 소실", "DROP INDEX activeProject;"],
  [
    "거절한 초안도 잠그는 미배포 요청 원장",
    `DROP TABLE requests; CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    sessionId TEXT NOT NULL,
    runId TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('prompt', 'steer', 'followUp')),
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    anchor TEXT NOT NULL,
    reason TEXT CHECK (reason IN ('unknown', 'removed', 'returned', 'rejected')),
    FOREIGN KEY (sessionId, runId) REFERENCES runs(sessionId, id),
    UNIQUE (sessionId, revision)
  ) STRICT;`,
  ],
  [
    "손상된 권한",
    "PRAGMA ignore_check_constraints=ON; UPDATE projects SET approvalMode='invalid';",
  ],
  [
    "예상 밖의 쓰기",
    "CREATE TRIGGER reset AFTER UPDATE ON appState BEGIN DELETE FROM projects; END;",
  ],
])("R15-AC1 %s DB는 검증에 실패하고 원본을 보존한다", (_, damage) => {
  const dir = directory()
  using db = openDatabase(dir)
  db.exec(project)
  db.exec(damage)
  db.close()
  expectProtected(dir)
})

function versionFour(db: DatabaseSync) {
  db.exec(`DROP TABLE editorDrafts; DROP TABLE terminalLeases; DROP TABLE toolSessions; DROP TABLE mutations; DROP TABLE usageCursor;
    ALTER TABLE usage DROP COLUMN rowHash;
    ALTER TABLE usage DROP COLUMN costReason;
    ALTER TABLE usage DROP COLUMN outcome;
    ALTER TABLE usage DROP COLUMN api;
    ALTER TABLE usage DROP COLUMN cacheRead;
    ALTER TABLE usage DROP COLUMN cacheWrite;
    PRAGMA user_version=4;`)
}

test("R07-AC2 v4 백업과 미확인 사용량을 보존하고 원본 검증을 추정하지 않는다", () => {
  const dir = directory()
  using old = openDatabase(dir)
  versionFour(old)
  old.exec(`${project}
    INSERT INTO usage(sessionId, sourceKey, measuredAt, inputTokens)
    VALUES ('s', 'legacy', 101, 7);`)
  old.close()

  using db = openDatabase(dir)
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(9)
  expect(
    db
      .prepare(`SELECT inputTokens, rowHash, outcome, costReason, readAt FROM usage
    LEFT JOIN usageCursor USING(sessionId) WHERE sourceKey='legacy'`)
      .get(),
  ).toEqual({
    inputTokens: 7,
    rowHash: null,
    outcome: null,
    costReason: null,
    readAt: null,
  })
  const backup = readdirSync(dir).find((name) => name.startsWith("desktop-v4-"))
  using saved = new DatabaseSync(join(dir, String(backup), "desktop.sqlite"), { readOnly: true })
  expect(saved.prepare("PRAGMA user_version").get()?.user_version).toBe(4)
  expect(
    saved.prepare("SELECT inputTokens FROM usage WHERE sourceKey='legacy'").get()?.inputTokens,
  ).toBe(7)
})

test("R10-AC4 v3 작업의 새 보호 기록이 중단 뒤 다시 열리고 원본과 구분된다", () => {
  const dir = directory()
  using prior = openDatabase(dir)
  versionFour(prior)
  prior.exec(`${project}
    INSERT INTO runs(id,sessionId,state,startedAt) VALUES ('r','s','interrupted',1);
    INSERT INTO checkpoints(id,runId,state,createdAt,sourceRef) VALUES ('c','r','ready',2,'snapshot');
    DROP TABLE IF EXISTS requests;
    PRAGMA user_version=3;
  `)
  prior.close()
  using next = openDatabase(dir)
  expect(readdirSync(dir).some((name) => name.startsWith("desktop-v3-"))).toBe(true)
  const record = next.prepare(`INSERT INTO mutations(
    id,sessionId,workspaceId,kind,checkpointId,runId,generation,toolCallId,ordinal,relativePath,
    rootIdentity,parentIdentity,indexRef,preRef,expectedRef,intent,stagedName,detachedName,state,createdAt)
    VALUES (?, 's','w','ai-write','c','r','g','call',0,'한글.txt','4:1','4:1','index','old','new','{}','stage','held','detached',3)`)
  record.run("id")
  expect(() => record.run("duplicate")).toThrow()
  next.close()
  using reopened = openDatabase(dir)
  expect(
    reopened
      .prepare(`SELECT m.state, c.sourceRef, m.relativePath, m.preRef, m.expectedRef
      FROM mutations m JOIN checkpoints c ON c.id=m.checkpointId WHERE m.sessionId='s'`)
      .get(),
  ).toEqual({
    state: "detached",
    sourceRef: "snapshot",
    relativePath: "한글.txt",
    preRef: "old",
    expectedRef: "new",
  })
})
test("R03-AC2 v2 업그레이드 후 등록 직전에 중단한 Worktree와 기존 세션을 함께 찾는다", () => {
  const dir = directory()
  using old = openDatabase(dir)
  versionFour(old)
  old.exec(`${project}
    DROP TABLE IF EXISTS mutations;
    DROP TABLE IF EXISTS requests;
    DROP TABLE IF EXISTS worktreeIntents;
    PRAGMA user_version=2;
  `)
  old.close()
  using db = openDatabase(dir)
  db.exec(`INSERT INTO worktreeIntents(id, projectId, displayPath, branch, oid, repoKey, createdAt)
    VALUES('intent', 'p', '별도 위치', 'topic', 'commit', 'common', 101)`)
  db.close()
  using reopened = openDatabase(dir)
  expect(
    reopened
      .prepare(`SELECT i.title, t.displayPath, t.branch FROM worktreeIntents t
      JOIN workspaces w ON w.projectId=t.projectId JOIN sessions s ON s.workspaceId=w.id
      JOIN sessionIndex i ON i.sessionId=s.id WHERE t.id='intent'`)
      .get(),
  ).toEqual({ title: "제목", displayPath: "별도 위치", branch: "topic" })
  expect(readdirSync(dir).some((name) => name.startsWith("desktop-v2-"))).toBe(true)
})

test("R08-AC4 / R14-AC2 v4에서 복구한 세션에 미확인 탭만 남기고 실행 권한은 복원하지 않는다", () => {
  const dir = directory()
  using prior = openDatabase(dir)
  versionFour(prior)
  prior.exec(project)
  prior.close()
  using migrated = openDatabase(dir)
  expect(migrated.prepare("SELECT * FROM terminalLeases").get()).toBeUndefined()
  migrated.exec(
    "INSERT INTO terminalLeases SELECT 'tab',workspaceId,'origin','opaque','cmd','opening',NULL FROM sessions WHERE id='s'",
  )
  migrated.close()
  using reopened = openDatabase(dir)
  expect(
    reopened
      .prepare(
        `SELECT t.state,t.proof,i.title FROM terminalLeases t JOIN sessions s ON s.workspaceId=t.workspaceId JOIN sessionIndex i ON s.id=i.sessionId`,
      )
      .get(),
  ).toEqual({ state: "opening", proof: null, title: "제목" })
  expect(readdirSync(dir).some((name) => name.startsWith("desktop-v4-"))).toBe(true)
})

test("R04-AC6 v3의 기존 초안과 전송 도중 끊긴 입력을 별도로 보존한다", () => {
  const dir = directory()
  using old = openDatabase(dir)
  versionFour(old)
  old.exec(`${project}
    DROP TABLE IF EXISTS mutations;
    DROP TABLE IF EXISTS requests;
    PRAGMA user_version=3;
    INSERT INTO recovery(sessionId,kind,itemKey,revision,body,updatedAt)
    VALUES ('s','composer','input',3,'다음 초안',102);
    INSERT INTO runs(id,sessionId,state,startedAt) VALUES ('r','s','running',101);
  `)
  old.close()
  using db = openDatabase(dir)
  db.exec(`INSERT INTO requests(id,sessionId,runId,kind,revision,body,anchor)
    VALUES ('a','s','r','prompt',2,'전송한 내용','before')`)
  db.close()
  using current = openDatabase(dir)
  expect(
    current
      .prepare(`SELECT d.body draft, q.body sent FROM recovery d JOIN requests q
    ON q.sessionId=d.sessionId WHERE q.id='a' AND d.itemKey='input'`)
      .get(),
  ).toEqual({ draft: "다음 초안", sent: "전송한 내용" })
  expect(readdirSync(dir).some((name) => name.startsWith("desktop-v3-"))).toBe(true)
})
function versionOne(dir: string) {
  using db = openDatabase(dir)
  versionFour(db)
  db.exec(`${project}
    UPDATE appState SET selectedSessionId='s', cleanExit=0;
    DROP TABLE IF EXISTS mutations;
    DROP TABLE IF EXISTS requests;
    DROP TABLE IF EXISTS worktreeIntents;
    ALTER TABLE appState DROP COLUMN runtimeIdentity;
    ALTER TABLE appState DROP COLUMN runtimePath;
    ALTER TABLE appState DROP COLUMN selectedProjectId;
    ALTER TABLE sessionIndex DROP COLUMN revision;
    ALTER TABLE projects DROP COLUMN revision;
    PRAGMA user_version=1;
  `)
}

test("AT15 구버전 변환 커밋이 실패하면 원본과 백업을 보존하고 재시작에서 변환한다", () => {
  const dir = directory()
  versionOne(dir)

  // 다른 읽기 연결이 있어도 변환을 시작할 수 있지만 독점 커밋은 실패한다.
  using reader = new DatabaseSync(join(dir, "desktop.sqlite"), { readOnly: true })
  reader.exec("BEGIN; SELECT id FROM projects")
  expectProtected(dir, /database is locked/)
  reader.close()

  const backup = readdirSync(dir).find((name) => name.startsWith("desktop-v1-"))
  expect(backup).toBeDefined()
  using saved = new DatabaseSync(join(dir, String(backup), "desktop.sqlite"), { readOnly: true })
  expect(saved.prepare("PRAGMA user_version").get()?.user_version).toBe(1)
  expect(saved.prepare("SELECT selectedSessionId, cleanExit FROM appState").get()).toEqual({
    selectedSessionId: "s",
    cleanExit: 0,
  })
  expect(saved.prepare("SELECT title, pinned FROM sessionIndex").get()).toEqual({
    title: "제목",
    pinned: 1,
  })

  using upgraded = openDatabase(dir)
  expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(9)
  expect(
    upgraded
      .prepare(`SELECT i.title, i.revision, a.cleanExit FROM appState a
    JOIN sessionIndex i ON i.sessionId=a.selectedSessionId`)
      .get(),
  ).toEqual({
    title: "제목",
    revision: 1,
    cleanExit: 0,
  })
  upgraded.close()

  using reopened = openDatabase(dir)
  expect(reopened.prepare("SELECT name, revision FROM projects").get()).toEqual({
    name: "작업",
    revision: 1,
  })
  expect(readdirSync(dir).filter((name) => name.startsWith("desktop-v1-"))).toHaveLength(2)
})

test("AT15 미래 버전의 미반영 WAL을 자동 체크포인트하거나 지우지 않는다", () => {
  const dir = directory()
  const file = join(dir, "desktop.sqlite")
  const source = join(directory(), "future.sqlite")
  using db = new DatabaseSync(source)
  db.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=999; CREATE TABLE future(id TEXT)")
  for (const suffix of ["", "-wal", "-shm"]) copyFileSync(source + suffix, file + suffix)
  const pending = readFileSync(`${file}-wal`)

  expectProtected(dir)
  expect(readFileSync(`${file}-wal`).equals(pending)).toBe(true)
})

test("AT15 DB 없는 폴더에 복구 저널이 남아 있으면 새 DB를 연결하지 않는다", () => {
  const dir = directory()
  const file = join(dir, "desktop.sqlite")
  writeFileSync(`${file}-journal`, "journal")
  expect(() => openDatabase(dir).close()).toThrow()
  expect(existsSync(file)).toBe(false)
  expect(readFileSync(`${file}-journal`, "utf8")).toBe("journal")
})

test("R15-AC1 쓰기 불가능한 DB는 변경 가능한 연결로 반환하지 않는다", () => {
  const dir = directory()
  const file = join(dir, "desktop.sqlite")
  using db = openDatabase(dir)
  db.exec(project)
  db.close()
  chmodSync(file, 0o444)
  try {
    expectProtected(dir)
  } finally {
    chmodSync(file, 0o600)
  }
})

test("R14-AC3 쓰기 중단 후 남은 저널로 커밋된 선택과 초안을 복원한다", () => {
  const dir = directory()
  const live = directory()
  using db = openDatabase(live)
  db.exec(`${project}
    UPDATE appState SET cleanExit=0, selectedProjectId='p';
    INSERT INTO recovery(sessionId, kind, itemKey, revision, body, updatedAt)
      VALUES('s', 'composer', 'draft', 2, '보존', 100);
    PRAGMA cache_size=1;
    BEGIN IMMEDIATE;
    UPDATE appState SET cleanExit=1, selectedProjectId=NULL;
    DELETE FROM recovery;
    DELETE FROM sessionIndex;
    UPDATE projects SET name='수정';
  `)
  for (const name of ["desktop.sqlite", "desktop.sqlite-journal"]) {
    copyFileSync(join(live, name), join(dir, name))
  }
  db.exec("ROLLBACK")

  using reopened = openDatabase(dir)
  expect(
    reopened
      .prepare(`SELECT selectedProjectId, cleanExit, body FROM appState
    JOIN recovery ON sessionId='s'`)
      .get(),
  ).toEqual({
    selectedProjectId: "p",
    cleanExit: 0,
    body: "보존",
  })
})

test("R15-AC1 기존 활성 폴더 중복이나 연결 오류 시 신뢰 변경을 모두 취소하고 퇴역 후만 재사용한다", () => {
  using db = openDatabase(directory())
  db.exec(project)
  const replacement = `
    INSERT INTO projects(id, rootKey, displayPath, name, sortOrder)
      VALUES('new', 'root', 'Root', '교체', 2);
    INSERT INTO workspaces(id, projectId, kind, rootKey, displayPath, identity)
      VALUES('new-w', 'new', 'local', 'root', 'Root', 'volume:new');
  `
  expect(() => db.exec(replacement)).toThrow(/UNIQUE/)
  expect(() =>
    db.exec(`INSERT INTO workspaces(id, projectId, kind, rootKey, displayPath, identity)
    VALUES('other', 'p', 'local', 'other', 'Other', 'volume:other')`),
  ).toThrow(/UNIQUE/)
  expect(() =>
    transaction(db, () =>
      db.exec(`
    UPDATE projects SET retiredAt=110 WHERE id='p';
    ${replacement}
  `),
    ),
  ).toThrow(/UNIQUE/)
  expect(db.prepare("SELECT id FROM projects WHERE retiredAt IS NULL").all()).toEqual([{ id: "p" }])
  expect(() => db.exec("INSERT INTO sessions VALUES('other', 'missing')")).toThrow(/FOREIGN KEY/)

  transaction(db, () =>
    db.exec(`
    UPDATE projects SET retiredAt=110 WHERE id='p';
    UPDATE workspaces SET retiredAt=110 WHERE id='w';
    ${replacement}
  `),
  )
  expect(
    db
      .prepare(`SELECT id, trustedIdentity, approvalMode FROM projects
    WHERE retiredAt IS NULL`)
      .get(),
  ).toEqual({
    id: "new",
    trustedIdentity: null,
    approvalMode: "always-ask",
  })
  expect(
    db
      .prepare(`SELECT w.projectId FROM sessions s JOIN workspaces w ON w.id=s.workspaceId
    WHERE s.id='s'`)
      .get()?.projectId,
  ).toBe("p")
})

test("R15-AC1 · R14-AC3 중복 사용량·다른 세션의 알림을 거부하고 색인 제거 후 복구 자료를 남긴다", () => {
  const dir = directory()
  using db = openDatabase(dir)
  db.exec(`${project}
    INSERT INTO sessions VALUES('other', 'w');
    INSERT INTO usage(sessionId, sourceKey, measuredAt, inputTokens) VALUES('s', 'batch', 111, 40);
    INSERT INTO runs(id, sessionId, state, startedAt) VALUES('r', 's', 'pending', 100);
    INSERT INTO checkpoints(id, runId, state, createdAt) VALUES('c', 'r', 'ready', 101);
    INSERT INTO changes(checkpointId, relativePath, beforeRef, indexBefore, attribution)
      VALUES('c', 'file', 'before', 'index', 'unknown');
    INSERT INTO restores VALUES('restore', 'c', 'pending');
    INSERT INTO restoreItems VALUES('restore', 'file', 'pre', 'h1', 'h2', 'pending');
  `)
  expect(() =>
    db.exec(`INSERT INTO usage(sessionId, sourceKey, measuredAt, inputTokens)
    VALUES('s', 'batch', 112, 40)`),
  ).toThrow(/UNIQUE/)
  expect(() =>
    db.exec(`INSERT INTO notifications(id, sessionId, runId, kind, createdAt)
    VALUES('n', 'other', 'r', 'error', 113)`),
  ).toThrow(/FOREIGN KEY/)
  expect(() =>
    db.exec(`INSERT INTO sessionIndex(sessionId, storeKey, ompSessionId, title, pinned, sortOrder, lastOpenedAt)
    VALUES('other', 'store', 'external', '중복', 0, 3, 114)`),
  ).toThrow(/UNIQUE/)
  db.exec("DELETE FROM sessionIndex WHERE sessionId='s'")
  db.close()

  using reopened = openDatabase(dir)
  expect(
    reopened
      .prepare(`SELECT i.preRef, c.beforeRef, c.indexBefore, u.inputTokens
    FROM restoreItems i JOIN restores t ON t.id=i.restoreId
    JOIN changes c ON c.checkpointId=t.checkpointId AND c.relativePath=i.relativePath
    JOIN checkpoints p ON p.id=t.checkpointId JOIN runs r ON r.id=p.runId
    JOIN usage u ON u.sessionId=r.sessionId WHERE r.sessionId='s'`)
      .get(),
  ).toEqual({
    preRef: "pre",
    beforeRef: "before",
    indexBefore: "index",
    inputTokens: 40,
  })
})
