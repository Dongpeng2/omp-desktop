import { randomUUID } from "node:crypto"
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, onTestFinished, test, vi } from "vitest"
import { openDatabase } from "../database"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import { objectHelper } from "../protection/object-helper.fixture"
import { Objects } from "../protection/objects"
import { openDocument } from "./document"
import { DraftEncryption } from "./draft-encryption"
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

  const storage = legacyStorage()
  return { db, storage, drafts: new EditorDrafts(db, storage) }
}

// 구형 Electron safeStorage만 대체하고 DB에는 v10 표식과 불투명한 번호만 보낸다.
function legacyStorage() {
  const values = new Map<string, string>()
  return {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((text: string) => {
      const id = `v10${values.size + 1}`
      values.set(id, text)
      return Buffer.from(id)
    }),
    decryptString: vi.fn((bytes: Buffer) => {
      const text = values.get(bytes.toString())
      if (!text) throw new Error("damaged")
      return text
    }),
  }
}

function stored(db: DatabaseSync, id = key.draftId) {
  const record = db
    .prepare("SELECT ciphertext FROM editorDrafts WHERE draftId=?")
    .get(id)?.ciphertext
  if (!(record instanceof Uint8Array)) throw new Error("missing")
  return Buffer.from(record)
}

test("R08-AC3 구형 편집본을 읽고 다시 편집할 때만 Windows 독립 보관본으로 바꾼다", async () => {
  const { db, storage, drafts } = setup()
  const saved = drafts.save(key, body)
  const legacy = stored(db)
  const protection = new DraftEncryption(storage, () => objectHelper, tmpdir())
  const current = new EditorDrafts(db, protection)
  await current.prepare(saved)
  expect(current.read(saved)).toEqual(body)
  expect(stored(db)).toEqual(legacy)
  const edited = { ...body, edited: "기존의 수정" }
  const next = current.save(saved, edited)
  const cipher = stored(db)
  expect(cipher.includes(edited.edited)).toBe(false)
  expect(cipher.includes("omp-desktop-editor-draft")).toBe(false)
  expect(() => drafts.read(next)).toThrow("disconnected")
  expect(stored(db)).toEqual(cipher)
  protection.close()
  expect(() => current.read(next)).toThrow("disconnected")
  const reopen = new EditorDrafts(db, new DraftEncryption(storage, () => objectHelper, tmpdir()))
  storage.isEncryptionAvailable.mockReturnValue(false)
  await reopen.prepare(next)
  expect(reopen.read(next)).toEqual(edited)
  expect(stored(db)).toEqual(cipher)
})

test("R08-AC3 R14-AC3 구형 편집본 보호 실패 후 재시도한 글을 재시작해 복구한다", async () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "desktop-draft-"))
  const data = join(dir.path, "private")
  const work = join(dir.path, "작업")
  mkdirSync(data)
  mkdirSync(work)
  const name = "메모.txt"
  const file = join(work, name)
  const original = "원본\r\n둘\n"
  const bytes = Buffer.from(`\uFEFF${original}`)
  writeFileSync(file, bytes)

  using initial = openDatabase(data)
  const projects = new Projects(initial)
  const { projectId, workspaceId } = projects.accept(projects.candidate(work).candidateId)
  function open(db: DatabaseSync, drafts: EditorDrafts) {
    const owner = new Projects(db)
    return openDocument(
      {
        db,
        projectId,
        workspaceId,
        root: inspectRoot(work),
        repository: undefined,
        sessionId: null,
        generation: randomUUID(),
        objects: new Objects(data, objectHelper),
        helper: objectHelper,
        assertAccess: () => owner.require(projectId, workspaceId),
      },
      drafts,
      name,
    )
  }

  const storage = legacyStorage()
  const previous = new EditorDrafts(initial, storage)
  const first = await open(initial, previous)
  const edited = "구형 편집본\n둘\n"
  first.draft(0, edited)
  const [saved] = previous.list(workspaceId, inspectRoot(work).identity)
  if (!saved) throw new Error("missing draft")
  const legacy = stored(initial, saved.draftId)
  initial.close()

  using db = openDatabase(data)
  let available = false
  const protection = new DraftEncryption(
    storage,
    () => (available ? objectHelper : { ...objectHelper, sha256: "0".repeat(64) }),
    data,
  )
  const drafts = new EditorDrafts(db, protection)
  const doc = await open(db, drafts)
  const recovered = doc.view()
  expect(recovered).toMatchObject({ original, edited, dirty: true, conflict: false, revision: 1 })
  expect(stored(db, saved.draftId)).toEqual(legacy)
  expect(() => doc.draft(1, "보관 실패")).toThrow("disconnected")
  expect(doc.view()).toEqual(recovered)
  expect(drafts.list(workspaceId, saved.rootIdentity)).toEqual([saved])
  expect(stored(db, saved.draftId)).toEqual(legacy)
  expect(readFileSync(file)).toEqual(bytes)

  available = true
  await protection.prepare(undefined, true, () => doc.view())
  const latest = "다시 수정한 글\n마지막 𠮷\n"
  expect(doc.draft(1, latest)).toMatchObject({ edited: latest, dirty: true, revision: 2 })
  protection.close()
  db.close()

  storage.isEncryptionAvailable.mockReturnValue(false)
  using restarted = openDatabase(data)
  const fresh = new DraftEncryption(storage, () => objectHelper, data)
  const restored = await open(restarted, new EditorDrafts(restarted, fresh))
  expect(restored.view()).toMatchObject({
    original,
    current: original,
    bom: true,
    edited: latest,
    dirty: true,
    conflict: false,
    revision: 2,
  })
  expect(readFileSync(file)).toEqual(bytes)
  fresh.close()
})

test("R08-AC3 바뀐 래핑 키·길이·인증 태그·행과 헬퍼 실패에서 보관본을 덮거나 지우지 않는다", async () => {
  const { db, storage } = setup()
  const open = () =>
    new EditorDrafts(db, new DraftEncryption(storage, () => objectHelper, tmpdir()))
  const first = open()
  expect(() => first.save(key, body)).toThrow("disconnected")
  await first.prepare()
  const a = first.save(key, body)
  const b = first.save(
    { ...key, draftId: "two", relativePath: "src/other.ts" },
    { ...body, edited: "다른 글" },
  )
  const bytes = stored(db)
  const other = stored(db, b.draftId)
  const set = db.prepare("UPDATE editorDrafts SET ciphertext=? WHERE draftId=?")
  const iv = 11 + bytes.readUInt16BE(9)
  expect(bytes.subarray(iv, iv + 12)).not.toEqual(other.subarray(iv, iv + 12))
  const failures = [
    other,
    bytes.subarray(0, iv - 1),
    bytes.subarray(0, iv + 28),
    ...[0, 1025, 1101, 65535].map((size) => {
      const copy = Buffer.from(bytes)
      copy.writeUInt16BE(size, 9)
      return copy
    }),
    ...[0, 8, 11, iv, iv + 12, iv + 28].map((pos) => {
      const copy = Buffer.from(bytes)
      copy[pos] = (copy[pos] ?? 0) ^ 1
      return copy
    }),
  ]
  for (const damage of failures) {
    set.run(damage, a.draftId)
    expect(() => first.read(a)).toThrow("disconnected")
    expect(() => first.save(a, body)).toThrow("disconnected")
    expect(() => first.complete(a)).toThrow("disconnected")
    expect(stored(db)).toEqual(damage)
    expect(first.read(b).edited).toBe("다른 글")
  }
  const bad = Buffer.from(bytes)
  bad[11] = (bad[11] ?? 0) ^ 1
  set.run(bad, a.draftId)
  const next = open()
  await expect(next.prepare(a)).rejects.toThrow("disconnected")
  expect(stored(db)).toEqual(bad)
  set.run(bytes, a.draftId)
  await next.prepare(a)
  expect(next.read(a)).toEqual(body)
  const foreign = new EditorDrafts(
    db,
    new DraftEncryption(storage, () => ({ ...objectHelper, sha256: "0".repeat(64) }), tmpdir()),
  )
  await expect(foreign.prepare(a)).rejects.toThrow("disconnected")
  expect(() => foreign.complete(a)).toThrow("disconnected")
  expect(stored(db)).toEqual(bytes)
})

test("R08-AC3 한 번에 한 키만 유지하며 다른 헤더로 교체된 보관본을 잘못 열지 않는다", async () => {
  const { db, storage } = setup()
  const open = () =>
    new EditorDrafts(db, new DraftEncryption(storage, () => objectHelper, tmpdir()))
  const x = open(),
    y = open()
  await x.prepare()
  await y.prepare()
  const a = x.save(key, body)
  const b = y.save({ ...key, draftId: "y", relativePath: "src/둘.ts" }, body)
  const original = stored(db)
  const other = stored(db, b.draftId)
  const reading = x.prepare(b)
  db.prepare("UPDATE editorDrafts SET ciphertext=? WHERE draftId=?").run(original, b.draftId)
  await expect(reading).rejects.toThrow("stale")
  expect(() => x.read(a)).toThrow("disconnected")
  db.prepare("UPDATE editorDrafts SET ciphertext=? WHERE draftId=?").run(other, b.draftId)
  await x.prepare(b)
  expect(x.read(b)).toEqual(body)
  await x.prepare(a)
  expect(x.read(a)).toEqual(body)
})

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
