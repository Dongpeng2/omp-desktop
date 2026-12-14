import { DatabaseSync } from "node:sqlite"
import { expect, onTestFinished, test, vi } from "vitest"
import { type DraftKey, type EditorContent, EditorDrafts } from "./drafts"

const key: DraftKey = {
  draftId: "draft-a",
  workspaceId: "one",
  rootIdentity: "volume:root",
  relativePath: "src/메모.ts",
  version: "snapshot-a",
  revision: 0,
}
const body: EditorContent = {
  original: "원본\r\n",
  edited: "수정한 내용\n",
  bom: true,
  generation: "editor-a",
}

function setup() {
  const db = new DatabaseSync(":memory:")
  onTestFinished(() => db.close())
  db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY) STRICT;
    INSERT INTO workspaces VALUES ('one'), ('two');
    CREATE TABLE editorDrafts(
      draftId TEXT PRIMARY KEY, workspaceId TEXT NOT NULL REFERENCES workspaces(id),
      rootIdentity TEXT NOT NULL, relativePath TEXT NOT NULL, pathKey TEXT NOT NULL,
      version TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), ciphertext BLOB NOT NULL,
      updatedAt INTEGER NOT NULL, UNIQUE(rootIdentity,pathKey)
    ) STRICT;`)

  // Windows 암호화 API만 대체하고 DB에는 불투명한 번호만 보낸다.
  const values = new Map<number, string>()
  const storage = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((text: string) => {
      const id = values.size + 1
      values.set(id, text)
      return Buffer.from([id])
    }),
    decryptString: vi.fn((bytes: Buffer) => {
      const text = values.get(bytes[0] ?? 0)
      if (!text) throw new Error("damaged")
      return text
    }),
  }
  return { db, storage, drafts: new EditorDrafts(db, storage) }
}

test("R08-AC3 미저장본은 원래 작업 위치와 파일 버전에서만 복구하고 목록에는 내용이 없다", () => {
  const { db, storage, drafts } = setup()
  const saved = drafts.save(key, body)
  expect(saved).toEqual({ ...key, revision: 1 })
  const reopened = new EditorDrafts(db, storage)
  expect(reopened.list("one", key.rootIdentity)).toEqual([saved])
  expect(reopened.list("two", key.rootIdentity)).toEqual([])
  expect(reopened.list("one", "other")).toEqual([])
  expect(reopened.read(saved)).toEqual(body)
  for (const change of [
    { draftId: "draft-b" },
    { workspaceId: "two" },
    { rootIdentity: "other" },
    { relativePath: "src/메모.TS" },
    { version: "snapshot-b" },
    { revision: 0 },
  ]) {
    expect(() => reopened.read({ ...saved, ...change })).toThrow("stale")
  }
})

test("R08-AC3 같은 파일의 다른 편집기와 이전 저장 완료는 새 편집본을 덮거나 지울 수 없다", () => {
  const { db, storage, drafts } = setup()
  const first = drafts.save(key, body)
  const other = new EditorDrafts(db, storage)
  const alias = { ...key, draftId: "draft-b", workspaceId: "two", relativePath: "SRC/메모.TS" }
  expect(() => other.save(alias, body)).toThrow("conflict")
  expect(() => other.save(key, body)).toThrow("conflict")
  for (const change of [{ original: "" }, { bom: false }, { generation: "editor-b" }]) {
    expect(() => other.save(first, { ...body, ...change })).toThrow("stale")
  }

  const latest = { ...body, edited: "추가 편집" }
  const second = other.save(first, latest)
  expect(second).toEqual({ ...key, revision: 2 })
  expect(() => drafts.save(first, body)).toThrow("stale")
  expect(() => drafts.complete(first)).toThrow("stale")
  expect(() => drafts.complete({ ...second, version: "other" })).toThrow("stale")
  expect(drafts.read(second)).toEqual(latest)
  drafts.complete(second)
  expect(other.list("one", key.rootIdentity)).toEqual([])
  expect(() => other.save(second, body)).toThrow("stale")
})

test("R08-AC3 다른 파일의 유효한 암호문을 붙여도 복구·덮어쓰기·삭제할 수 없다", () => {
  const { db, drafts } = setup()
  const saved = drafts.save(key, body)
  const other = drafts.save(
    { ...key, draftId: "draft-b", relativePath: "다른 파일" },
    { ...body, edited: "다른 내용" },
  )
  db.prepare(`UPDATE editorDrafts SET ciphertext =
    (SELECT ciphertext FROM editorDrafts WHERE draftId = ?) WHERE draftId = ?`).run(
    other.draftId,
    saved.draftId,
  )
  expect(() => drafts.read(saved)).toThrow("disconnected")
  expect(() => drafts.save(saved, body)).toThrow("disconnected")
  expect(() => drafts.complete(saved)).toThrow("disconnected")
  expect(drafts.list("one", key.rootIdentity)).toContainEqual(saved)
  expect(drafts.read(other).edited).toBe("다른 내용")
})

test("R08-AC3 암호화할 수 없거나 복호화 검증에 실패하면 이전 복구본을 보존한다", () => {
  const { storage, drafts } = setup()
  storage.isEncryptionAvailable.mockReturnValue(false)
  expect(() => drafts.save(key, body)).toThrow("disconnected")
  expect(drafts.list("one", key.rootIdentity)).toEqual([])

  storage.isEncryptionAvailable.mockReturnValue(true)
  const saved = drafts.save(key, body)
  const update = () => drafts.save(saved, { ...body, edited: "다음 편집" })
  storage.isEncryptionAvailable.mockReturnValue(false)
  expect(() => drafts.read(saved)).toThrow("disconnected")
  expect(update).toThrow("disconnected")
  expect(() => drafts.complete(saved)).toThrow("disconnected")
  expect(drafts.list("one", key.rootIdentity)).toEqual([saved])

  storage.isEncryptionAvailable.mockReturnValue(true)
  storage.encryptString.mockImplementationOnce((text) => {
    throw new Error(text)
  })
  expect(update).toThrow(/^disconnected$/)
  storage.encryptString.mockReturnValueOnce(Buffer.from([255]))
  expect(update).toThrow("disconnected")
  storage.decryptString.mockReturnValueOnce("broken")
  expect(update).toThrow("disconnected")
  expect(drafts.read(saved)).toEqual(body)
})

test("R08-AC3 변경 트랜잭션마다 편집 버전을 대조하고 복구 불가 시에도 같은 파일을 보호한다", () => {
  const { db, storage, drafts } = setup()
  const first = drafts.save(key, body)
  const blocked = () => drafts.dirty(key.rootIdentity, "SRC/메모.TS")
  expect(drafts.dirty("other", key.relativePath)).toBe(false)
  expect(drafts.dirty(key.rootIdentity, "src/메모.js")).toBe(false)
  db.exec("BEGIN IMMEDIATE")
  drafts.guard(first)
  const second = drafts.save(first, { ...body, edited: "저장 도중 편집" })
  expect(() => drafts.guard(first)).toThrow("stale")
  expect(() => drafts.guard({ ...second, workspaceId: "two" })).toThrow("stale")
  storage.isEncryptionAvailable.mockReturnValue(false)
  expect(() => drafts.guard(second)).toThrow("disconnected")
  expect(blocked()).toBe(true)
  storage.isEncryptionAvailable.mockReturnValue(true)
  drafts.guard(second)
  drafts.complete(second)
  expect(blocked()).toBe(false)
  expect(() => drafts.guard(second)).toThrow("stale")
  db.exec("ROLLBACK")
  expect(blocked()).toBe(true)
  expect(drafts.read(first)).toEqual(body)
})
