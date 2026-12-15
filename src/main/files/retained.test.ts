import { randomUUID } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import type { Consent } from "../../shared/consent"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { Projects } from "../projects"
import { idle } from "../updates/startup"
import { EditorDrafts } from "./drafts"
import { retained, reviewDraft } from "./retained"

function setup() {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "draft-owner-")))
  const db = openDatabase(folder)
  onTestFinished(() => {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  })
  const projects = new Projects(db)
  const { workspaceId } = projects.accept(projects.candidate(folder).candidateId)
  const rootIdentity = String(
    db.prepare("SELECT identity FROM workspaces WHERE id=?").get(workspaceId)?.identity,
  )
  const sealed = new Map<string, string>()
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString(text: string) {
      const id = randomUUID()
      sealed.set(id, text)
      return Buffer.from(id)
    },
    decryptString: vi.fn((cipher: Buffer) => sealed.get(cipher.toString()) ?? ""),
  }
  const drafts = new EditorDrafts(db, storage)
  function save(relativePath: string) {
    return drafts.save(
      {
        workspaceId,
        rootIdentity,
        draftId: randomUUID(),
        revision: 0,
        version: "old",
        relativePath,
      },
      { edited: "복구 대상\n\t본문", original: "원래 값", generation: randomUUID(), bom: false },
    )
  }
  const key = save("report.md")
  const review = { draftId: key.draftId, revision: key.revision }
  const authorize = vi.fn(async (_prompt: Consent) => {})
  const ordinary = vi.fn(async () => true)
  return { db, key, save, drafts, storage, authorize, ordinary, review }
}

test("R08-AC3 보관본 확인 후 키를 준비하는 동안 교체된 행은 열거나 지우지 않는다", async () => {
  const { db, storage, authorize, ordinary, review } = setup()
  const latest = Buffer.from("교체됨")
  const drafts = new EditorDrafts(db, {
    ...storage,
    async prepare() {
      expect(authorize).toHaveBeenCalledTimes(1)
      db.prepare("UPDATE editorDrafts SET ciphertext=?").run(latest)
    },
  })
  storage.decryptString.mockClear()
  await expect(reviewDraft(db, drafts, review, authorize, ordinary)).rejects.toThrow("stale")
  expect(storage.decryptString).not.toHaveBeenCalled()
  expect(ordinary).not.toHaveBeenCalled()
  expect(
    db.prepare("SELECT draftId FROM editorDrafts WHERE ciphertext=?").get(latest)?.draftId,
  ).toBe(review.draftId)
})
test("R08-AC3 목록은 원문을 해독하지 않고 정상 편집본은 전용 폐기 경로에서 처리하지 않는다", async () => {
  const { db, drafts, storage, authorize, ordinary, review } = setup()
  storage.decryptString.mockClear()
  const page = retained(db)
  expect(page.items).toEqual([
    {
      ...review,
      project: expect.any(String),
      relativePath: "report.md",
      updatedAt: expect.any(Number),
      retired: false,
    },
  ])
  expect(storage.decryptString).not.toHaveBeenCalled()
  expect(await reviewDraft(db, drafts, review, authorize, ordinary)).toBe("open")
  expect(authorize).toHaveBeenCalledTimes(1)
  expect(ordinary).toHaveBeenCalled()
  expect(idle(db)).toBe(false)
})
test("R08-AC3 돌아갈 세션이 없는 Worktree의 편집본은 작업 위치를 억지로 열지 않고 내용을 확인한다", async () => {
  const { db, drafts, key, authorize, ordinary } = setup()
  const orphan = randomUUID()
  db.prepare(`INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,repoKey,identity)
  SELECT ?,projectId,'worktree',rootKey||'/branch',displayPath||'/branch','repo',identity FROM workspaces WHERE id=?`).run(
    orphan,
    key.workspaceId,
  )
  const review = drafts.save(
    { ...key, workspaceId: orphan, relativePath: "orphan.md", draftId: randomUUID(), revision: 0 },
    drafts.read(key),
  )
  await reviewDraft(db, drafts, review, authorize, ordinary)
  expect(ordinary).not.toHaveBeenCalled()
  expect(authorize.mock.calls[1]?.[0].draftReview?.text).toBe("복구 대상\n\t본문")
  expect(authorize.mock.calls[2]?.[0].draftDiscard).toBe(true)
})
test("R08-AC3 사라진 작업 위치의 복구본을 디스크 접근 없이 읽고, 마지막 확인을 취소해도 그대로 남긴다", async () => {
  const { db, drafts, key, review, ordinary } = setup()
  db.exec(
    "UPDATE workspaces SET retiredAt=30; UPDATE projects SET retiredAt=30, trustedIdentity=NULL",
  )
  expect(retained(db).items[0]?.retired).toBe(true)
  const prompts: Consent[] = []
  const authorize = async (p: Consent) => {
    prompts.push(p)
    if (prompts.length === 3) throw new DesktopError("cancelled")
  }
  await expect(reviewDraft(db, drafts, review, authorize, ordinary)).rejects.toThrow("cancelled")
  expect(prompts[1]?.draftReview?.text).toBe("복구 대상\n\t본문")
  expect(prompts[2]?.draftDiscard).toBe(true)
  expect(ordinary).not.toHaveBeenCalled()
  expect(drafts.read(key).edited).toBe("복구 대상\n\t본문")
  expect(idle(db)).toBe(false)
})
test("R08-AC3 다른 PC에서 복호화되지 않아도 개별 세 단계를 거쳐야만 그 암호문 한 건이 정리된다", async () => {
  const { db, key, save, drafts, storage, review, authorize, ordinary } = setup()
  const other = save("다른 파일.txt")
  storage.decryptString.mockImplementation(() => {
    throw new Error("unavailable")
  })
  expect(await reviewDraft(db, drafts, review, authorize, ordinary)).toBe("discarded")
  expect(authorize).toHaveBeenCalledTimes(3)
  expect(authorize.mock.calls[1]?.[0].notice).toContain("Windows")
  expect(authorize.mock.calls[2]?.[0]).toMatchObject({ destructive: true, draftDiscard: true })
  expect(ordinary).not.toHaveBeenCalled()
  expect(drafts.dirty(key.rootIdentity, key.relativePath)).toBe(false)
  expect(drafts.list(key.workspaceId, key.rootIdentity)).toEqual([other])
  expect(idle(db)).toBe(false)
})
for (const moment of [1, 2, 3])
  test(`R08-AC3 검토 단계 ${moment}에서 암호문이 교체되면 동의가 있어도 최신 바이트를 보존한다`, async () => {
    const { db, key, drafts, review, ordinary } = setup()
    ordinary.mockResolvedValue(false)
    let step = 0
    await expect(
      reviewDraft(
        db,
        drafts,
        review,
        async () => {
          if (++step === moment) db.exec("UPDATE editorDrafts SET ciphertext=x'ABCD'")
        },
        ordinary,
      ),
    ).rejects.toThrow("stale")
    expect(step).toBe(moment)
    expect(
      db
        .prepare("SELECT hex(ciphertext) AS bytes FROM editorDrafts WHERE draftId=?")
        .get(key.draftId)?.bytes,
    ).toBe("ABCD")
  })
test("R08-AC3 마지막 확인 중에 편집기를 열거나 디스크 파일이 다시 나타나면 폐기하지 않는다", async () => {
  const { db, key, drafts, review, ordinary, authorize } = setup()
  ordinary.mockResolvedValueOnce(false)
  await expect(reviewDraft(db, drafts, review, authorize, ordinary)).rejects.toThrow("stale")
  expect(drafts.read(key).edited).toContain("복구 대상")
  ordinary.mockResolvedValue(false)
  await expect(
    reviewDraft(
      db,
      drafts,
      review,
      async (p) => {
        if (p.draftDiscard) db.exec("INSERT INTO openEditor VALUES('work','file')")
      },
      ordinary,
    ),
  ).rejects.toThrow("busy")
  expect(drafts.read(key).edited).toContain("복구 대상")
})
