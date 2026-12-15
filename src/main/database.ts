import {
  closeSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  rmSync,
} from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"

const uuidV4 = "xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx".replaceAll("x", "[0-9a-f]")

const migrations = [
  `CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    rootKey TEXT NOT NULL,
    displayPath TEXT NOT NULL,
    name TEXT NOT NULL,
    trustedIdentity TEXT,
    approvalMode TEXT NOT NULL DEFAULT 'always-ask'
      CHECK (approvalMode IN ('always-ask', 'always-ask-cached', 'write', 'yolo')),
    sortOrder INTEGER NOT NULL,
    retiredAt INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX activeProject ON projects(rootKey) WHERE retiredAt IS NULL;

  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    projectId TEXT NOT NULL REFERENCES projects(id),
    kind TEXT NOT NULL CHECK (kind IN ('local', 'worktree')),
    rootKey TEXT NOT NULL,
    displayPath TEXT NOT NULL,
    repoKey TEXT,
    identity TEXT NOT NULL,
    retiredAt INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX activeWorkspace ON workspaces(rootKey) WHERE retiredAt IS NULL;
  CREATE UNIQUE INDEX activeLocal ON workspaces(projectId) WHERE kind='local' AND retiredAt IS NULL;

  CREATE TABLE terminalShortcuts (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL REFERENCES workspaces(id),
    title TEXT NOT NULL,
    command TEXT NOT NULL,
    revision INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL REFERENCES workspaces(id)
  ) STRICT;
  CREATE INDEX workspaceSessions ON sessions(workspaceId);

  CREATE TABLE sessionIndex (
    sessionId TEXT PRIMARY KEY REFERENCES sessions(id),
    storeKey TEXT NOT NULL,
    ompSessionId TEXT NOT NULL,
    title TEXT NOT NULL,
    pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
    sortOrder INTEGER NOT NULL,
    archivedAt INTEGER,
    deletedAt INTEGER,
    lastOpenedAt INTEGER NOT NULL,
    UNIQUE (storeKey, ompSessionId)
  ) STRICT;
  CREATE INDEX recentSessions ON sessionIndex(deletedAt, archivedAt, lastOpenedAt DESC);

  CREATE TABLE githubBindings (
    projectId TEXT NOT NULL REFERENCES projects(id),
    host TEXT NOT NULL,
    accountKey TEXT NOT NULL,
    login TEXT NOT NULL,
    remoteName TEXT NOT NULL,
    repositoryKey TEXT NOT NULL,
    PRIMARY KEY (projectId, remoteName)
  ) STRICT;

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    sessionId TEXT NOT NULL REFERENCES sessions(id),
    state TEXT NOT NULL,
    startedAt INTEGER NOT NULL,
    endedAt INTEGER,
    stopReason TEXT,
    UNIQUE (sessionId, id)
  ) STRICT;

  CREATE TABLE recovery (
    sessionId TEXT NOT NULL REFERENCES sessions(id),
    kind TEXT NOT NULL CHECK (kind IN ('composer', 'editor')),
    itemKey TEXT NOT NULL,
    revision INTEGER NOT NULL,
    baseHash TEXT,
    body TEXT NOT NULL,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (sessionId, kind, itemKey)
  ) STRICT;

  CREATE TABLE checkpoints (
    id TEXT PRIMARY KEY,
    runId TEXT NOT NULL REFERENCES runs(id),
    state TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    sourceRef TEXT
  ) STRICT;

  CREATE TABLE changes (
    checkpointId TEXT NOT NULL REFERENCES checkpoints(id),
    relativePath TEXT NOT NULL,
    beforeRef TEXT NOT NULL,
    afterRef TEXT,
    indexBefore TEXT NOT NULL,
    indexAfter TEXT,
    attribution TEXT NOT NULL,
    PRIMARY KEY (checkpointId, relativePath)
  ) STRICT;

  CREATE TABLE restores (
    id TEXT PRIMARY KEY,
    checkpointId TEXT NOT NULL REFERENCES checkpoints(id),
    state TEXT NOT NULL
  ) STRICT;

  CREATE TABLE restoreItems (
    restoreId TEXT NOT NULL REFERENCES restores(id),
    relativePath TEXT NOT NULL,
    preRef TEXT NOT NULL,
    preHash TEXT NOT NULL,
    expectedHash TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (restoreId, relativePath)
  ) STRICT;

  CREATE TABLE usage (
    sessionId TEXT NOT NULL REFERENCES sessions(id),
    sourceKey TEXT NOT NULL,
    provider TEXT,
    model TEXT,
    measuredAt INTEGER NOT NULL,
    inputTokens INTEGER,
    outputTokens INTEGER,
    cost REAL,
    currency TEXT,
    PRIMARY KEY (sessionId, sourceKey)
  ) STRICT;

  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    sessionId TEXT NOT NULL REFERENCES sessions(id),
    runId TEXT,
    kind TEXT NOT NULL,
    targetKey TEXT,
    createdAt INTEGER NOT NULL,
    readAt INTEGER,
    FOREIGN KEY (sessionId, runId) REFERENCES runs(sessionId, id)
  ) STRICT;

  CREATE TABLE appState (
    id INTEGER PRIMARY KEY CHECK (id=1),
    cleanExit INTEGER NOT NULL CHECK (cleanExit IN (0, 1)),
    selectedSessionId TEXT REFERENCES sessions(id),
    openItems TEXT NOT NULL CHECK (json_valid(openItems))
  ) STRICT;
  INSERT INTO appState(id, cleanExit, openItems) VALUES(1, 1, '[]');`,

  `ALTER TABLE projects ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0);
   ALTER TABLE sessionIndex ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0);
   ALTER TABLE appState ADD COLUMN selectedProjectId TEXT REFERENCES projects(id);
   ALTER TABLE appState ADD COLUMN runtimePath TEXT;
   ALTER TABLE appState ADD COLUMN runtimeIdentity TEXT;`,

  `CREATE TABLE worktreeIntents (
    id TEXT PRIMARY KEY,
    projectId TEXT NOT NULL REFERENCES projects(id),
    displayPath TEXT NOT NULL UNIQUE,
    branch TEXT NOT NULL,
    oid TEXT NOT NULL,
    repoKey TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  ) STRICT;`,

  `CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    sessionId TEXT NOT NULL,
    runId TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('prompt', 'steer', 'followUp')),
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    anchor TEXT NOT NULL,
    reason TEXT CHECK (reason IN ('unknown', 'removed', 'returned', 'rejected')),
    FOREIGN KEY (sessionId, runId) REFERENCES runs(sessionId, id)
  ) STRICT;
  CREATE UNIQUE INDEX requestRevision ON requests(sessionId, revision) WHERE reason IS NOT 'rejected';`,
  `CREATE TABLE mutations (
    id TEXT PRIMARY KEY,
    sessionId TEXT REFERENCES sessions(id),
    workspaceId TEXT NOT NULL REFERENCES workspaces(id),
    kind TEXT NOT NULL CHECK(kind IN ('ai-write','editor-save','restore','restore-undo')),
    checkpointId TEXT REFERENCES checkpoints(id),
    runId TEXT,
    generation TEXT NOT NULL,
    toolCallId TEXT,
    sourceId TEXT,
    restoreId TEXT REFERENCES restores(id),
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    relativePath TEXT NOT NULL,
    rootIdentity TEXT NOT NULL,
    parentIdentity TEXT NOT NULL,
    indexRef TEXT NOT NULL,
    preRef TEXT NOT NULL,
    expectedRef TEXT NOT NULL,
    observedRef TEXT,
    intent TEXT NOT NULL CHECK(json_valid(intent)),
    stagedName TEXT NOT NULL,
    detachedName TEXT NOT NULL,
    stagedIdentity TEXT,
    state TEXT NOT NULL CHECK(state IN ('pending','ready','prepared','detached','published','completed','cancelled','conflict')),
    createdAt INTEGER NOT NULL,
    FOREIGN KEY (sessionId,runId) REFERENCES runs(sessionId,id),
    CHECK((sessionId IS NULL) = (kind = 'editor-save')),
    CHECK(kind != 'ai-write' OR (runId IS NOT NULL AND checkpointId IS NOT NULL AND toolCallId IS NOT NULL)),
    CHECK(kind NOT IN ('restore','restore-undo') OR (restoreId IS NOT NULL AND sourceId IS NOT NULL)),
    UNIQUE (runId,toolCallId,relativePath),
    UNIQUE (restoreId,ordinal)
  ) STRICT;
  CREATE INDEX mutationHistory ON mutations(workspaceId,relativePath,createdAt);
  CREATE UNIQUE INDEX pendingMutation ON mutations(rootIdentity,relativePath)
    WHERE state NOT IN ('completed','cancelled');`,

  `ALTER TABLE usage ADD COLUMN api TEXT;
   ALTER TABLE usage ADD COLUMN cacheRead INTEGER;
   ALTER TABLE usage ADD COLUMN cacheWrite INTEGER;
   ALTER TABLE usage ADD COLUMN outcome TEXT CHECK (outcome IN ('completed', 'aborted', 'error', 'unknown'));
   ALTER TABLE usage ADD COLUMN costReason TEXT;
   ALTER TABLE usage ADD COLUMN rowHash TEXT CHECK (rowHash IS NULL OR (
     length(rowHash)=64 AND rowHash NOT GLOB '*[^0-9a-f]*' AND outcome IS NOT NULL
     AND costReason IS CASE WHEN cost IS NULL THEN 'unavailable' WHEN currency IS NULL THEN 'currency' END
   ));
   CREATE TABLE usageCursor (
     sessionId TEXT PRIMARY KEY REFERENCES sessions(id),
     offset INTEGER NOT NULL CHECK (offset BETWEEN 1 AND 9007199254740991),
     hash TEXT NOT NULL CHECK (length(hash)=64 AND hash NOT GLOB '*[^0-9a-f]*'),
     readAt INTEGER NOT NULL CHECK (readAt BETWEEN 0 AND 8640000000000000)
   ) STRICT;`,

  `CREATE TABLE toolSessions (
    sessionId TEXT PRIMARY KEY REFERENCES sessions(id),
    mode TEXT CHECK(mode IN ('plan','implement')),
    approval TEXT CHECK(approval IS NULL OR mode IS 'plan'),
    boundary INTEGER CHECK(boundary > 256),
    digest TEXT CHECK(length(digest) = 64),
    CHECK((boundary IS NULL) = (digest IS NULL))
  ) STRICT;`,
  `CREATE TABLE terminalLeases (
    terminalId TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL REFERENCES workspaces(id),
    generation TEXT NOT NULL,
    jobKey TEXT NOT NULL UNIQUE,
    shellId TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('opening','bound')),
    proof TEXT,
    CHECK ((state='opening' AND proof IS NULL) OR (state='bound' AND proof IS NOT NULL AND json_valid(proof)))
  ) STRICT;`,

  `CREATE TABLE editorDrafts (
    draftId TEXT PRIMARY KEY, workspaceId TEXT NOT NULL REFERENCES workspaces(id),
    rootIdentity TEXT NOT NULL, relativePath TEXT NOT NULL, pathKey TEXT NOT NULL,
    version TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), ciphertext BLOB NOT NULL,
    updatedAt INTEGER NOT NULL, UNIQUE(rootIdentity,pathKey)
  ) STRICT;`,

  `ALTER TABLE notifications RENAME TO oldNotifications;
  CREATE TABLE notifications (
    id TEXT PRIMARY KEY CHECK (octet_length(id)=36 AND id GLOB '${uuidV4}'),
    sessionId TEXT NOT NULL REFERENCES sessions(id) CHECK (trim(sessionId)<>'' AND instr(sessionId,char(0))=0),
    runId TEXT NOT NULL CHECK (trim(runId)<>'' AND instr(runId,char(0))=0),
    kind TEXT NOT NULL,
    targetKey TEXT UNIQUE CHECK (octet_length(targetKey)=36 AND targetKey GLOB '${uuidV4}'),
    createdAt INTEGER NOT NULL CHECK (createdAt BETWEEN 0 AND 8640000000000000),
    readAt INTEGER CHECK (readAt BETWEEN createdAt AND 8640000000000000),
    CHECK ((kind IN ('approval', 'question') AND targetKey IS NOT NULL)
        OR (kind IN ('completed', 'error') AND targetKey IS NULL)),
    FOREIGN KEY (sessionId, runId) REFERENCES runs(sessionId, id)
  ) STRICT;
  CREATE UNIQUE INDEX notificationEvent ON notifications(kind, runId, COALESCE(targetKey,''));
  CREATE UNIQUE INDEX notificationOutcome ON notifications(runId) WHERE targetKey IS NULL;
  INSERT INTO notifications(id, sessionId, runId, kind, targetKey, createdAt, readAt)
    SELECT id, sessionId, runId, kind, targetKey, createdAt, readAt FROM oldNotifications;
  DROP TABLE oldNotifications;

  CREATE TRIGGER notificationHistory BEFORE UPDATE ON notifications
  WHEN OLD.id IS NOT NEW.id OR OLD.sessionId IS NOT NEW.sessionId OR OLD.runId IS NOT NEW.runId
    OR OLD.kind IS NOT NEW.kind OR OLD.targetKey IS NOT NEW.targetKey OR OLD.createdAt IS NOT NEW.createdAt
    OR (OLD.readAt IS NOT NULL AND OLD.readAt IS NOT NEW.readAt)
  BEGIN
    SELECT RAISE(ABORT, 'Notification history is immutable');
  END;`,

  `CREATE TABLE notificationResult (
    id TEXT PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
    startOffset INTEGER NOT NULL CHECK(startOffset>0),
    endOffset INTEGER NOT NULL CHECK(endOffset BETWEEN startOffset AND 9007199254740991),
    digest TEXT NOT NULL CHECK(octet_length(digest)=64 AND instr(digest,char(0))=0 AND digest NOT GLOB '*[^0-9a-f]*')
  ) STRICT;
  CREATE TRIGGER completionOnly BEFORE INSERT ON notificationResult
  WHEN NOT EXISTS(SELECT 1 FROM notifications WHERE id=NEW.id AND kind='completed')
  BEGIN
    SELECT RAISE(ABORT,'Not a completion');
  END;
  CREATE TRIGGER resultHistory BEFORE UPDATE ON notificationResult
  BEGIN
    SELECT RAISE(ABORT,'Result is immutable');
  END;`,
]

export function transaction<T>(db: DatabaseSync, body: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = body()
    db.exec("COMMIT")
    return result
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK")
    throw error
  }
}

function checkData(db: DatabaseSync) {
  if (
    db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get() ||
    !db.prepare("SELECT 1 FROM appState WHERE id=1").get()
  ) {
    throw new Error("Invalid database contents")
  }
}

export function validate(db: DatabaseSync) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version
  if (typeof version !== "number" || version < 1 || version > migrations.length) {
    throw new Error("Unsupported database version")
  }

  // 무결성 검사만으로는 사라진 제약이나 추가된 트리거를 판별할 수 없다.
  using model = new DatabaseSync(":memory:")
  for (const step of migrations.slice(0, version)) model.exec(step)
  const schema = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name"
  if (!isDeepStrictEqual(db.prepare(schema).all(), model.prepare(schema).all())) {
    throw new Error("Unknown database schema")
  }
  checkData(db)
  return version
}

function migrate(db: DatabaseSync, version: number) {
  for (const step of migrations.slice(version)) db.exec(step)
  checkData(db)
  db.exec(`PRAGMA user_version=${migrations.length}`)
}

function backup(userData: string, file: string, version: number) {
  // 쓰기 연결이 BEGIN IMMEDIATE로 다른 쓰기를 막은 동안 별도 읽기 연결로 보존한다.
  using source = new DatabaseSync(file, { readOnly: true })
  const dir = mkdtempSync(join(userData, `desktop-v${version}-`))
  const target = join(dir, "desktop.sqlite")
  try {
    source.prepare("VACUUM INTO ?").run(target)
    using copy = new DatabaseSync(target, { readOnly: true })
    if (validate(copy) !== version) throw new Error("Database backup mismatch")
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function createDatabase(userData: string, file: string) {
  const stage = mkdtempSync(join(userData, "desktop-new-"))
  const candidate = join(stage, "desktop.sqlite")
  try {
    using db = new DatabaseSync(candidate)
    transaction(db, () => migrate(db, 0))
    db.close()
    // 완성된 파일만 게시하고, 그 사이 생긴 원본은 절대 교체하지 않는다.
    linkSync(candidate, file)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

export function openDatabase(userData: string): DatabaseSync {
  const file = join(userData, "desktop.sqlite")
  const current = lstatSync(file, { throwIfNoEntry: false })
  const journal = lstatSync(`${file}-journal`, { throwIfNoEntry: false })
  const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false })
  const shared = lstatSync(`${file}-shm`, { throwIfNoEntry: false })
  if ([current, journal, wal, shared].some((entry) => entry && !entry.isFile())) {
    throw new Error("Invalid database file")
  }

  if (!current) {
    if (journal || wal || shared) throw new Error("Missing database with pending recovery")
    createDatabase(userData, file)
  } else if (wal || shared) {
    // 쓰기 연결은 닫기만 해도 WAL을 원본에 반영하므로 먼저 읽기 전용으로 검사한다.
    using reader = new DatabaseSync(file, { readOnly: true })
    validate(reader)
  } else if (journal) {
    // 중단된 트랜잭션은 읽기 전용으로 복구할 수 없으므로 사본에서 먼저 확인한다.
    const stage = mkdtempSync(join(userData, "desktop-recovery-"))
    const copy = join(stage, "desktop.sqlite")
    try {
      copyFileSync(file, copy)
      copyFileSync(`${file}-journal`, `${copy}-journal`)
      using recovered = new DatabaseSync(copy)
      validate(recovered)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }

  // SQLite는 쓰기 권한이 없어도 읽기 전용으로 열고 BEGIN IMMEDIATE에 성공할 수 있다.
  closeSync(openSync(file, "r+"))
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true })
  try {
    db.exec("PRAGMA trusted_schema=OFF")
    transaction(db, () => {
      const version = validate(db)
      if (version < migrations.length) {
        backup(userData, file, version)
        migrate(db, version)
      }
    })
    // 편집기 수명은 이 연결에만 속하고 미저장본만 재시작 뒤에 남는다.
    db.exec(`CREATE TEMP TABLE openEditor (rootIdentity TEXT NOT NULL, pathKey TEXT NOT NULL,
      PRIMARY KEY(rootIdentity, pathKey)) WITHOUT ROWID`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
