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
import { expect, onTestFailed, onTestFinished, test } from "vitest"
import { failurePhases } from "../../tests/fixtures/failure-phases"
import { legacyNotifications } from "../../tests/fixtures/legacy-notifications"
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

const notificationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const ticket = "bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb"
const requestId = "cccccccc-cccc-4ccc-accc-cccccccccccc"

test("R15-AC1 · R14-AC3 재시작 후 프로젝트, 세션 색인, 사용량, 알림과 복구 상태를 유지한다", () => {
  const dir = directory()
  using db = openDatabase(dir)
  transaction(db, () =>
    db.exec(`${project}
    INSERT INTO runs(id, sessionId, state, startedAt) VALUES('r', 's', 'running', 101);
    INSERT INTO recovery(sessionId, kind, itemKey, revision, body, updatedAt)
      VALUES('s', 'composer', 'draft', 4, '초안', 102);
    INSERT INTO usage(sessionId, sourceKey, measuredAt, outputTokens) VALUES('s', 'r', 103, 9);
    INSERT INTO notifications(id, sessionId, runId, kind, targetKey, createdAt)
      VALUES('${notificationId}', 's', 'r', 'question', '${ticket}', 104);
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
      u.cost, n.kind, n.targetKey, r.state, d.body, a.cleanExit, a.openItems, a.runtimePath, a.runtimeIdentity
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
    targetKey: ticket,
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
    "숨은 문자가 붙은 알림 대상",
    `PRAGMA ignore_check_constraints=ON;
    INSERT INTO runs(id, sessionId, state, startedAt) VALUES('r', 's', 'running', 100);
    INSERT INTO notifications VALUES('${notificationId}', 's', 'r', 'question', '${ticket}'||char(0), 101, NULL);`,
  ],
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
  db.exec(`${legacyNotifications}
    DROP TABLE editorDrafts; DROP TABLE terminalLeases; DROP TABLE toolSessions; DROP TABLE mutations; DROP TABLE usageCursor;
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
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(11)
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

const legacyInbox = `
  ${project}
  INSERT INTO runs(id, sessionId, state, startedAt) VALUES('r', 's', 'completed', 100);
  INSERT INTO notifications VALUES('${notificationId}', 's', 'r', 'completed', NULL, 104, 105);
`

test.each([8, 9])(
  "R15-AC1 다른 순서로 만들어진 v%i 알림 DB는 백업·변환 없이 원본을 보존한다",
  (version) => {
    const dir = directory()
    using db = openDatabase(dir)
    db.exec(
      `DROP TABLE editorDrafts; DROP TABLE terminalLeases; ${version === 8 ? "DROP TABLE notificationResult;" : ""} PRAGMA user_version=${version};`,
    )
    db.close()
    expectProtected(dir, /Unknown database schema/)
    expect(readdirSync(dir).filter((name) => name.startsWith("desktop-v"))).toEqual([])
  },
)
test.each([true, false])(
  "R07-AC4 v9 알림 변환은 편집본과 열린 터미널을 보존하고 불량 행이면 원본·백업을 유지한다 (불량=%s)",
  (invalid) => {
    const dir = directory()
    using old = openDatabase(dir)
    old.exec(`${legacyNotifications}
 PRAGMA user_version=9;
 ${legacyInbox}
 INSERT INTO terminalLeases VALUES('term','w','g','job','pwsh','bound','{}');
 INSERT INTO editorDrafts VALUES('draft','w','volume:file','한글.txt','한글.TXT','v',7,X'0099FF',111);`)
    if (invalid) old.exec("UPDATE notifications SET targetKey='not-a-ticket'")
    const rows = (db: DatabaseSync) =>
      db
        .prepare(`SELECT n.*, t.terminalId,t.generation,t.jobKey,t.state,t.proof,
 d.draftId,d.revision,d.relativePath,d.ciphertext FROM notifications n,terminalLeases t,editorDrafts d`)
        .get()
    const expected = rows(old)
    old.close()
    if (invalid) expectProtected(dir, /CHECK/)
    else {
      using updated = openDatabase(dir)
      expect(updated.prepare("PRAGMA user_version").get()?.user_version).toBe(11)
      expect(rows(updated)).toEqual(expected)
      expect(
        updated.prepare("SELECT name FROM sqlite_schema WHERE sql LIKE '%oldNotifications%'").all(),
      ).toEqual([])
      updated
        .prepare("INSERT INTO notificationResult VALUES(?,?,?,?)")
        .run(notificationId, 34, 56, "a1".repeat(32))
      updated.close()
      using again = openDatabase(dir)
      expect(again.prepare("SELECT * FROM notificationResult").get()).toEqual({
        id: notificationId,
        startOffset: 34,
        endOffset: 56,
        digest: "a1".repeat(32),
      })
    }
    const backup = readdirSync(dir).find((name) => name.startsWith("desktop-v9-"))
    expect(backup).toBeDefined()
    using saved = new DatabaseSync(join(dir, String(backup), "desktop.sqlite"), { readOnly: true })
    expect(saved.prepare("PRAGMA user_version").get()?.user_version).toBe(9)
    expect(rows(saved)).toEqual(expected)
  },
)

test("R07-AC4 완료 알림만 한 번 확정한 원본 범위를 다시 열 수 있고 질문에는 붙이지 않는다", () => {
  const dir = directory()
  const digest = "9a".repeat(32)
  {
    using db = openDatabase(dir)
    db.exec(legacyInbox)
    db.exec(
      `INSERT INTO notifications VALUES('${requestId}', 's', 'r', 'question', '${ticket}', 103, NULL)`,
    )
    const put = db.prepare("INSERT INTO notificationResult VALUES(?,?,?,?)")
    expect(() => put.run(requestId, 301, 558, digest)).toThrow(/completion/)
    expect(() => put.run(notificationId, 700, 558, digest)).toThrow(/CHECK/)
    expect(() => put.run(notificationId, 0, 558, digest)).toThrow(/CHECK/)
    expect(() => put.run(notificationId, 301, 558, digest + "\0")).toThrow(/CHECK/)
    expect(() => put.run(notificationId, 301, 558, "g".repeat(64))).toThrow(/CHECK/)
    put.run(notificationId, 301, 558, digest)
    expect(() => db.exec("UPDATE notificationResult SET endOffset=900")).toThrow(/immutable/)
  }
  using reopened = openDatabase(dir)
  expect(reopened.prepare("SELECT * FROM notificationResult").all()).toEqual([
    { id: notificationId, startOffset: 301, endOffset: 558, digest },
  ])
  reopened.prepare("DELETE FROM notifications WHERE id=?").run(notificationId)
  expect(reopened.prepare("SELECT * FROM notificationResult").get()).toBeUndefined()
})

test.each([
  ["실행 누락", "NULL, 'error', NULL", /NOT NULL/],
  ["질문 대상 누락", "'r', 'question', NULL", /CHECK/],
  ["원문 대상", "'r', 'approval', 'text'", /CHECK/],
  ["종료 중복", "'r', 'completed', NULL", /UNIQUE/],
  ["종료 결과 충돌", "'r', 'error', NULL", /UNIQUE/],
] as const)("R07-AC3 v4 알림 %s 시 변환을 취소하고 원본과 백업을 보존한다", (_, row, failure) => {
  const time = failurePhases("prepare")
  onTestFailed(time.report)
  try {
    const dir = directory()
    using old = openDatabase(dir)
    time.next("old-rows")
    versionFour(old)
    old.exec(`${legacyInbox}
    INSERT INTO notifications VALUES('${requestId}', 's', ${row}, 106, NULL);`)
    const rows = old.prepare("SELECT * FROM notifications ORDER BY id").all()
    old.close()

    time.next("verify-original")
    expectProtected(dir, failure)
    time.next("verify-backup")
    const backup = readdirSync(dir).find((name) => name.startsWith("desktop-v4-"))
    expect(backup).toBeDefined()
    using saved = new DatabaseSync(join(dir, String(backup), "desktop.sqlite"), { readOnly: true })
    expect(saved.prepare("PRAGMA user_version").get()?.user_version).toBe(4)
    expect(saved.prepare("SELECT * FROM notifications ORDER BY id").all()).toEqual(rows)
  } finally {
    time.finish()
  }
})

test("R07-AC3 알림에는 정확한 v4 UUID·종류별 대상·유효한 시각만 저장한다", () => {
  using db = openDatabase(directory())
  db.exec(`${project}
    INSERT INTO runs(id, sessionId, state, startedAt) VALUES('r', 's', 'running', 100);`)
  const insert = db.prepare("INSERT INTO notifications VALUES(?, 's', 'r', ?, ?, ?, ?)")
  for (const invalid of [
    "not-a-uuid",
    ticket.toUpperCase(),
    ticket.replace("-4", "-1"),
    ticket.replace("-9", "-7"),
    ticket.replace("-", "a"),
    `${ticket}\0tail`,
  ]) {
    expect(() => insert.run(invalid, "completed", null, 101, null)).toThrow(/CHECK/)
    expect(() => insert.run(notificationId, "question", invalid, 101, null)).toThrow(/CHECK/)
  }
  expect(() => insert.run(notificationId, "unknown", null, 101, null)).toThrow(/CHECK/)
  expect(() => insert.run(notificationId, "error", ticket, 101, null)).toThrow(/CHECK/)
  expect(() => insert.run(notificationId, "approval", null, 101, null)).toThrow(/CHECK/)
  for (const [created, read] of [
    [-1, null],
    [101.5, null],
    [101, 100],
    [101, 101.5],
    [101, 8640000000000001],
    [8640000000000001, null],
  ] as const) {
    expect(() => insert.run(notificationId, "question", ticket, created, read)).toThrow(
      /CHECK|INTEGER/,
    )
  }
  insert.run(notificationId, "question", ticket, 101, null)
  for (const kind of ["question", "approval"]) {
    expect(() => insert.run(requestId, kind, ticket, 102, null)).toThrow(/UNIQUE/)
  }
  insert.run(requestId, "approval", notificationId, 103, null)
})

test("R07-AC4 v4의 읽음·안 읽음 알림을 보존하고 원래 대상에 읽음 시각만 한 번 기록한다", () => {
  const dir = directory()
  using old = openDatabase(dir)
  versionFour(old)
  old.exec(`${legacyInbox}
    INSERT INTO notifications VALUES('${requestId}', 's', 'r', 'approval', '${ticket}', 102, NULL);`)
  const rows = old.prepare("SELECT * FROM notifications ORDER BY id").all()
  old.close()

  using db = openDatabase(dir)
  expect(db.prepare("SELECT * FROM notifications ORDER BY id").all()).toEqual(rows)
  db.exec(`INSERT INTO sessions VALUES('other', 'w');
    INSERT INTO runs(id, sessionId, state, startedAt) VALUES('r2','s','completed',100),('r3','other','completed',100);`)
  for (const change of [
    `id='${ticket}'`,
    "runId='r2'",
    "sessionId='other', runId='r3'",
    "kind='question'",
    `targetKey='${notificationId}'`,
    "createdAt=103",
  ]) {
    expect(() => db.exec(`UPDATE notifications SET ${change} WHERE readAt IS NULL`)).toThrow(
      /immutable/,
    )
  }
  expect(() => db.exec("UPDATE notifications SET readAt=101 WHERE readAt IS NULL")).toThrow(/CHECK/)
  db.exec("UPDATE notifications SET readAt=102 WHERE readAt IS NULL")
  expect(() => db.exec("UPDATE notifications SET readAt=NULL")).toThrow(/immutable/)
  expect(() => db.exec("UPDATE notifications SET readAt=106")).toThrow(/immutable/)
  expect(() => db.exec("DELETE FROM runs WHERE id='r'")).toThrow(/FOREIGN KEY/)
  db.close()

  using reopened = openDatabase(dir)
  expect(reopened.prepare("SELECT id, readAt FROM notifications ORDER BY id").all()).toEqual([
    { id: notificationId, readAt: 105 },
    { id: requestId, readAt: 102 },
  ])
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
  expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(11)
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

test("AT15 · R15-AC1 변환 실패 뒤 구버전에서 계속 작업한 경우 WAL의 최신 내용으로 백업하고 재개한다", () => {
  const dir = directory()
  versionOne(dir)
  const file = join(dir, "desktop.sqlite")
  using old = new DatabaseSync(file)
  old.exec("BEGIN; SELECT id FROM projects")
  expectProtected(dir, /database is locked/)
  old.exec("ROLLBACK")

  const first = readdirSync(dir).find((name) => name.startsWith("desktop-v1-"))
  expect(first).toBeDefined()
  const prior = join(dir, String(first), "desktop.sqlite")
  const saved = readFileSync(prior)

  // 구버전 연결을 열어 둬서 최신 커밋은 본 파일이 아니라 WAL에만 남긴다.
  old.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0")
  const base = readFileSync(file)
  old.exec(`BEGIN IMMEDIATE;
    UPDATE sessionIndex SET title='바꾼 제목', pinned=0, sortOrder=7 WHERE sessionId='s';
    INSERT INTO recovery(sessionId, kind, itemKey, revision, body, updatedAt)
      VALUES('s', 'composer', 'input', 3, '새 초안', 102);
    COMMIT;`)
  expect(readFileSync(file).equals(base)).toBe(true)

  const selection = `SELECT i.title, i.pinned, i.sortOrder, d.body FROM appState a
    JOIN sessionIndex i ON i.sessionId=a.selectedSessionId
    JOIN recovery d ON d.sessionId=i.sessionId WHERE d.kind='composer' AND d.itemKey='input'`
  const latest = { title: "바꾼 제목", pinned: 0, sortOrder: 7, body: "새 초안" }
  using migrated = openDatabase(dir)
  expect(migrated.prepare("PRAGMA user_version").get()?.user_version).toBe(11)
  expect(migrated.prepare(selection).get()).toEqual(latest)
  old.close()
  migrated.close()

  using reopened = openDatabase(dir)
  expect(reopened.prepare(selection).get()).toEqual(latest)
  expect(readFileSync(prior).equals(saved)).toBe(true)
  const fresh = readdirSync(dir).find((name) => name.startsWith("desktop-v1-") && name !== first)
  expect(fresh).toBeDefined()
  using backup = new DatabaseSync(join(dir, String(fresh), "desktop.sqlite"), { readOnly: true })
  expect(backup.prepare("PRAGMA user_version").get()?.user_version).toBe(1)
  expect(backup.prepare(selection).get()).toEqual(latest)
})

test("AT15 · R15-AC1 v4 변환 실패 후 재시작해도 원본을 바꾸지 않고 이전 백업의 별도 사본만 복구한다", () => {
  const dir = directory()
  const prior = join(mkdtempSync(join(dir, "desktop-v4-")), "desktop.sqlite")
  const rows = (db: DatabaseSync) =>
    db
      .prepare(`SELECT i.title, i.pinned, i.sortOrder, n.* FROM sessionIndex i
        JOIN notifications n ON n.sessionId=i.sessionId ORDER BY n.createdAt`)
      .all()
  using old = openDatabase(dir)
  versionFour(old)
  old.exec(`${legacyInbox}
    INSERT INTO notifications VALUES('${requestId}', 's', 'r', 'question', '${ticket}', 101, NULL);`)
  const earlier = rows(old)
  old.prepare("VACUUM INTO ?").run(prior)
  const saved = readFileSync(prior)

  // v4에서는 질문과 승인에 같은 대상을 쓸 수 있지만 v10 변환 중 고유 제약에 걸린다.
  old.exec(`UPDATE sessionIndex SET title='새 제목', pinned=0, sortOrder=7;
    INSERT INTO notifications VALUES('${ticket}', 's', 'r', 'approval', '${ticket}', 102, NULL);`)
  const latest = rows(old)
  old.close()
  expectProtected(dir, /UNIQUE/)
  expect(readFileSync(prior).equals(saved)).toBe(true)
  const fresh = readdirSync(dir).find(
    (name) => name.startsWith("desktop-v4-") && join(dir, name, "desktop.sqlite") !== prior,
  )
  expect(fresh).toBeDefined()
  const backup = join(dir, String(fresh), "desktop.sqlite")
  const snapshot = readFileSync(backup)

  expectProtected(dir, /UNIQUE/)
  expect(readFileSync(backup).equals(snapshot)).toBe(true)
  using preserved = new DatabaseSync(backup, { readOnly: true })
  expect(preserved.prepare("PRAGMA user_version").get()?.user_version).toBe(4)
  expect(rows(preserved)).toEqual(latest)

  const restored = directory()
  copyFileSync(prior, join(restored, "desktop.sqlite"))
  using migrated = openDatabase(restored)
  expect(migrated.prepare("PRAGMA user_version").get()?.user_version).toBe(11)
  migrated.close()
  using reopened = openDatabase(restored)
  expect(rows(reopened)).toEqual(earlier)
  expect(readFileSync(prior).equals(saved)).toBe(true)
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

test("AT15 · R15-AC1 신버전 DB의 중단된 쓰기를 원본에서 복구하거나 이전 백업으로 바꾸지 않는다", () => {
  const dir = directory()
  const backup = mkdtempSync(join(dir, "desktop-v1-"))
  versionOne(backup)
  const saved = readFileSync(join(backup, "desktop.sqlite"))

  // 시험용 작성자는 별도 폴더에서만 실행하고, 검사 대상에는 중단 시점의 사본만 둔다.
  const live = directory()
  {
    using db = openDatabase(live)
    db.exec(`${project}
      PRAGMA user_version=999;
      PRAGMA cache_size=1;
      BEGIN IMMEDIATE;
      UPDATE appState SET cleanExit=0;
      DELETE FROM sessionIndex;
      UPDATE projects SET name='미확정';
    `)
    for (const name of ["desktop.sqlite", "desktop.sqlite-journal"]) {
      copyFileSync(join(live, name), join(dir, name))
    }
    db.exec("ROLLBACK")
  }
  const journal = join(dir, "desktop.sqlite-journal")
  const pending = readFileSync(journal)
  const files = readdirSync(dir)

  expectProtected(dir, /Unsupported database version/)
  expect(readFileSync(journal).equals(pending)).toBe(true)
  expect(readFileSync(join(backup, "desktop.sqlite")).equals(saved)).toBe(true)
  expect(readdirSync(dir)).toEqual(files)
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
    VALUES('${notificationId}', 'other', 'r', 'error', 113)`),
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
