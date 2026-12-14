// v1–v4의 sqlite_schema 원문과 동일해야 구버전의 무결성 검사를 통과한다.
export const legacyNotifications = `DROP TABLE notificationResult;
  DROP TABLE notifications;
  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    sessionId TEXT NOT NULL REFERENCES sessions(id),
    runId TEXT,
    kind TEXT NOT NULL,
    targetKey TEXT,
    createdAt INTEGER NOT NULL,
    readAt INTEGER,
    FOREIGN KEY (sessionId, runId) REFERENCES runs(sessionId, id)
  ) STRICT;`
