import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { expect, onTestFinished, test, vi } from "vitest"
import { filesApi } from "../../shared/files"
import type { Operation } from "../../shared/ipc"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import {
  type Defer,
  objectHelper as helper,
  testMutation,
} from "../protection/object-helper.fixture"
import { inspectFile, Objects } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { idle } from "../updates/startup"
import { Files } from "./controller"
import { openDocument } from "./document"
import { DraftEncryption } from "./draft-encryption"
import { EditorDrafts } from "./drafts"

const relativePath = "글.txt"
const original = "원본\r\n둘\n"

function setup(defer: Defer = onTestFinished) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-document-")))
  const cwd = join(dir, "작업")
  const data = join(dir, "private")
  mkdirSync(cwd)
  mkdirSync(data)
  const db = openDatabase(data)
  defer(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const projects = new Projects(db)
  const { projectId, workspaceId } = projects.accept(projects.candidate(cwd).candidateId)
  const root = inspectRoot(cwd)
  const objects = new Objects(data, helper)
  const ctx: WorkspaceContext = {
    db,
    projectId,
    workspaceId,
    root,
    objects,
    helper,
    sessionId: null,
    generation: randomUUID(),
    repository: undefined,
    assertAccess: () => projects.require(projectId),
  }
  const values = new Map<string, string>()
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString(text: string) {
      const id = randomUUID()
      values.set(id, text)
      return Buffer.from(id)
    },
    decryptString(bytes: Buffer) {
      const value = values.get(bytes.toString())
      if (!value) throw new Error("invalid")
      return value
    },
  }
  const drafts = new EditorDrafts(db, storage)
  const file = join(cwd, relativePath)
  writeFileSync(file, `\uFEFF${original}`)
  const open = () => openDocument(ctx, drafts, relativePath)
  return { ctx, open, file, db, drafts, storage, objects, cwd }
}

function editor() {
  const { ctx, db, cwd, file } = setup()
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: new EventEmitter(),
  }) as unknown as BrowserWindow
  const files = new Files(
    win,
    db,
    () => true,
    (_, generation) => ({ ...ctx, generation }),
    () => helper,
    cwd,
  )
  onTestFinished(() => {
    win.emit("closed")
  })
  const handlers = new Map<string, unknown>()
  files.bind((op, run) => handlers.set(op.channel, run))
  function request<I, O>({ channel }: Operation<I, O>, input: I) {
    const handler = handlers.get(channel) as (input: I) => O | Promise<O>
    return handler(input)
  }
  const target = { projectId: ctx.projectId, workspaceId: ctx.workspaceId }
  async function open() {
    const { handle, revision } = await request(filesApi.read, { ...target, path: relativePath })
    return { ...target, handle, revision }
  }
  return { files, file, request, open, target, cwd, db, win }
}

test("R12-AC1 최근 확인한 위치의 실제 문서 한 개만 한 번 연다", async () => {
  const { files, request, target, cwd, db, win, open } = editor()
  const folder = join(cwd, ".agents", "skills", "guide")
  const path = ".agents/skills/guide/SKILL.md"
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(cwd, path), "첫 번째")
  const inspect = async () => {
    const { inspectionId } = await request(filesApi.skills, target)
    return { ...target, path, inspectionId }
  }
  const read = async (input: Awaited<ReturnType<typeof inspect>>) => request(filesApi.read, input)
  const first = await inspect()
  await expect(read({ ...first, path: relativePath })).rejects.toThrow("stale")
  await expect(read(first)).rejects.toThrow("stale")
  const previous = await inspect()
  const other = await inspect()
  await expect(read(previous)).rejects.toThrow("stale")
  await expect(read({ ...other, workspaceId: randomUUID() })).rejects.toThrow("stale")
  const changed = await inspect()
  renameSync(join(cwd, path), join(folder, "before.md"))
  writeFileSync(join(cwd, path), "두 번째")
  await expect(read(changed)).rejects.toThrow("stale")
  const failed = await inspect()
  writeFileSync(join(cwd, path), Buffer.alloc(256 * 1024 + 1))
  await expect(request(filesApi.skills, target)).rejects.toThrow("unsupported")
  await expect(read(failed)).rejects.toThrow("stale")
  writeFileSync(join(cwd, path), "세 번째")
  for (const event of ["did-start-navigation", "render-process-gone"]) {
    const query = await inspect()
    win.webContents.emit(event)
    await expect(read(query)).rejects.toThrow("stale")
  }
  const old = await inspect()
  files.reset()
  await expect(read(old)).rejects.toThrow("stale")
  const active = await open()
  const occupied = await inspect()
  await expect(read(occupied)).rejects.toThrow("busy")
  await request(filesApi.close, active)
  await expect(read(occupied)).rejects.toThrow("stale")
  const current = await inspect()
  const doc = await read(current)
  expect(doc.edited).toBe("세 번째")
  await request(filesApi.close, { ...target, handle: doc.handle, revision: doc.revision })
  await expect(read(current)).rejects.toThrow("stale")
  const revoked = await inspect()
  db.exec("UPDATE projects SET trustedIdentity=NULL")
  await expect(read(revoked)).rejects.toThrow("denied")
  expect(readFileSync(join(cwd, path), "utf8")).toBe("세 번째")
  expect(db.prepare("SELECT * FROM openEditor").all()).toEqual([])
  expect(files.editing).toBe(false)
})

test("R08-AC2 열린 문서의 해당 편집 버전에서만 원래 개행으로 선택하고 외부 변경을 거절한다", async () => {
  const { files, file, request, open } = editor()
  const first = await open()
  const range = { start: 0, end: 5, expected: "원본\n둘\n" }
  await expect(files.selection(first, range)).resolves.toMatchObject({
    path: relativePath,
    text: original,
  })
  await request(filesApi.close, first)
  const key = await open()
  await expect(files.selection(first, range)).rejects.toThrow("stale")
  const revision = await request(filesApi.draft, { ...key, text: "편집\n둘\n" })
  const current = { ...key, revision }
  const edited = { ...range, expected: "편집\n둘\n" }
  await expect(files.selection(key, edited)).rejects.toThrow("stale")
  await expect(files.selection(current, edited)).resolves.toMatchObject({
    path: relativePath,
    text: "편집\r\n둘\n",
  })
  expect(readFileSync(file, "utf8")).toBe(`\uFEFF${original}`)
  writeFileSync(file, "\uFEFF편집\r\n둘\n")
  await expect(files.selection(current, edited)).rejects.toThrow("conflict")
})

test("R08-AC2 원문 확인 중 세대가 바뀌면 진행 중인 선택과 이전 핸들의 재시도를 거절한다", async () => {
  const { files, open } = editor()
  const key = await open()
  const range = { start: 0, end: 2, expected: "원본" }
  const pending = files.selection(key, range)
  files.reset()
  await expect(pending).rejects.toThrow("stale")
  await expect(files.selection(key, range)).rejects.toThrow("stale")
})

test("R08-AC3 새 Windows 키를 만들지 못해도 원본을 열고 확인하지 못한 편집을 보관했다고 표시하지 않는다", async () => {
  const { ctx, db, storage, cwd, file } = setup()
  let available = false
  const encryption = new DraftEncryption(
    storage,
    () => (available ? helper : { ...helper, sha256: "0".repeat(64) }),
    cwd,
  )
  const drafts = new EditorDrafts(db, encryption)
  const doc = await openDocument(ctx, drafts, relativePath)
  expect(doc.view().edited).toBe(original)
  expect(() => doc.draft(0, "보관 실패")).toThrow("disconnected")
  expect(doc.view()).toMatchObject({ revision: 0, dirty: false, edited: original })
  expect(drafts.list(ctx.workspaceId, ctx.root.identity)).toEqual([])
  expect(readFileSync(file, "utf8")).toBe("\ufeff" + original)
  await expect(encryption.prepare(undefined, true, () => doc.view())).rejects.toThrow(
    "disconnected",
  )
  expect(drafts.list(ctx.workspaceId, ctx.root.identity)).toEqual([])
  available = true
  await expect(
    encryption.prepare(undefined, true, () => {
      throw new DesktopError("stale")
    }),
  ).rejects.toThrow("stale")
  expect(() => doc.draft(0, "낡은 문서")).toThrow("disconnected")
  await encryption.prepare(undefined, true, () => doc.view())
  expect(doc.draft(0, "보관됨")).toMatchObject({ revision: 1, edited: "보관됨" })
  expect(drafts.list(ctx.workspaceId, ctx.root.identity)).toHaveLength(1)
  expect((await openDocument(ctx, drafts, relativePath)).view().edited).toBe("보관됨")
})

test("R08-AC3 현재 암호문만 버릴 수 있고 미저장본이 있으면 제품 업데이트를 보류한다", async () => {
  const { open, db, file, drafts, ctx } = setup()
  const original = readFileSync(file)
  expect(idle(db)).toBe(true)
  const doc = await open()
  const revision = doc.draft(0, "편집 중").revision
  expect(idle(db)).toBe(false)
  const next = doc.draft(revision, "최근 편집").revision
  expect(() => doc.discard(revision)).toThrow("stale")
  expect((await open()).view().edited).toBe("최근 편집")
  expect(drafts.dirty(ctx.root.identity, relativePath)).toBe(true)
  doc.discard(next)
  expect(idle(db)).toBe(true)
  expect((await open()).view().dirty).toBe(false)
  expect(readFileSync(file)).toEqual(original)
})
test("R08-AC3 승인 도중 더 최근 편집 또는 작업 세대 전환 시 이전 요청을 버리고 암호문을 남긴다", async () => {
  const { open, ctx, objects, file, db } = setup()
  const doc = await open()
  doc.draft(0, "승인 대상")
  const other = await open()
  await expect(
    doc.save(1, async () => {
      expect(db.isTransaction).toBe(false)
      other.draft(1, "나중 편집")
      return true
    }),
  ).rejects.toThrow("stale")
  await expect(
    other.save(2, async () => {
      ctx.generation = randomUUID()
      return true
    }),
  ).rejects.toThrow("stale")
  expect((await open()).view()).toMatchObject({ revision: 2, dirty: true, edited: "나중 편집" })
  expect(readFileSync(file, "utf8")).toBe(`\uFEFF${original}`)
  expect(readdirSync(objects.directory)).toEqual([])
})

test("R08-AC3 파일 ID와 본문이 같아도 승인 중 부모가 교체되면 원본과 편집을 보존한다", async () => {
  const { ctx, drafts, cwd, file, objects } = setup()
  const parent = join(cwd, "parent")
  mkdirSync(parent)
  renameSync(file, join(parent, relativePath))
  const doc = await openDocument(ctx, drafts, `parent/${relativePath}`)
  doc.draft(0, "새 본문")
  const result = await doc.save(1, async () => {
    const old = join(cwd, "old")
    renameSync(parent, old)
    mkdirSync(parent)
    renameSync(join(old, relativePath), join(parent, relativePath))
    return true
  })
  expect(result).toMatchObject({
    dirty: true,
    conflict: true,
    edited: "새 본문",
    current: original,
  })
  expect(readdirSync(objects.directory)).toEqual([])
})

test("R08-AC3 게시 준비 중 새 편집이 도착하면 원장과 새 암호문을 남기고 쓰지 않는다", async () => {
  const { open, db, file, ctx } = setup()
  const doc = await open()
  doc.draft(0, "승인 대상")
  const other = await open()
  const verify = ctx.assertAccess
  ctx.assertAccess = () => {
    verify()
    if (db.isTransaction || !db.prepare("SELECT 1 FROM mutations WHERE state='pending'").get())
      return
    ctx.assertAccess = verify
    other.draft(1, "새 편집")
  }
  await expect(doc.save(1, async () => true)).rejects.toThrow("stale")
  expect(readFileSync(file, "utf8")).toBe(`\uFEFF${original}`)
  expect(db.prepare("SELECT state FROM mutations").get()).toEqual({ state: "pending" })
  expect((await open()).view()).toMatchObject({ revision: 2, dirty: true, edited: "새 편집" })
})

test("R08-AC3 게시 직후 외부에서 같은 내용의 다른 파일로 교체하면 초안을 완료하지 않는다", async () => {
  const { open, db, file, ctx } = setup()
  const doc = await open()
  doc.draft(0, "사용자")
  const verify = ctx.assertAccess
  ctx.assertAccess = () => {
    verify()
    if (!db.prepare("SELECT 1 FROM mutations WHERE state='completed'").get()) return
    ctx.assertAccess = verify
    renameSync(file, `${file}.old`)
    writeFileSync(file, "\uFEFF사용자")
  }
  await expect(doc.save(1, async () => true)).rejects.toThrow("conflict")
  expect(readFileSync(`${file}.old`, "utf8")).toBe("\uFEFF사용자")
  expect((await open()).view()).toMatchObject({
    dirty: true,
    conflict: true,
    original,
    edited: "사용자",
  })
})

test("R08-AC1 원래 바이트로 되돌린 편집은 현재 초안만 완료하고 디스크와 보호 원장은 건드리지 않는다", async () => {
  const { open, objects, db, file } = setup()
  const doc = await open()
  doc.draft(0, "편집")
  doc.draft(1, "원본\n둘\n")
  const confirm = vi.fn(async () => true)
  const saved = await doc.save(2, confirm)
  expect(saved).toMatchObject({ dirty: false, conflict: false, revision: 3, current: original })
  expect(confirm).not.toHaveBeenCalled()
  expect((await open()).view().dirty).toBe(false)
  expect(readFileSync(file, "utf8")).toBe(`\uFEFF${original}`)
  expect(readdirSync(objects.directory)).toEqual([])
  expect(db.prepare("SELECT 1 FROM mutations").get()).toBeUndefined()
})

test("R08-AC3 승인 중 같은 바이트의 인덱스로 교체해도 보호 사본을 만들지 않고 멈춘다", async () => {
  const { ctx, open, file, cwd, objects } = setup()
  const git = (...args: string[]) =>
    execFileSync("C:\\Program Files\\Git\\cmd\\git.exe", args, {
      cwd,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
      },
    })
  git("init", "-q")
  ctx.repository = ctx.root
  writeFileSync(join(cwd, "stage"), "index data")
  git("add", "stage")
  const index = join(cwd, ".git", "index")
  const before = readFileSync(index)
  const doc = await open()
  doc.draft(0, "편집")
  const result = await doc.save(1, async () => {
    renameSync(index, join(cwd, "previous-index"))
    writeFileSync(index, before)
    return true
  })
  expect(result).toMatchObject({ conflict: true, dirty: true, current: original, edited: "편집" })
  expect(readFileSync(file, "utf8")).toBe(`\uFEFF${original}`)
  expect(readdirSync(objects.directory)).toEqual([])
})

testMutation(
  "R08-AC3 다른 파일을 스테이징해도 복구·외부 열기가 가능하고 승인 중 변경은 재승인한다",
  undefined,
  async (_, defer) => {
    const { ctx, open, cwd, file, objects } = setup(defer)
    const git = (...args: string[]) =>
      execFileSync("C:\\Program Files\\Git\\cmd\\git.exe", args, {
        cwd,
        windowsHide: true,
        env: {
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ALLOW_PROTOCOL: "",
        },
      })
    git("init", "-q")
    ctx.repository = ctx.root
    function stage(content: string) {
      writeFileSync(join(cwd, "other"), content)
      git("add", "other")
    }

    const doc = await open()
    doc.draft(0, "편집")
    stage("복구 전")
    expect(await doc.text(1)).toBe("편집")
    const recovered = await open()
    expect(recovered.view()).toMatchObject({ conflict: false, dirty: true, edited: "편집" })
    stage("승인 전")
    const blocked = await recovered.save(1, async () => {
      stage("승인 중")
      return true
    })
    expect(blocked).toMatchObject({
      conflict: true,
      dirty: true,
      current: original,
      edited: "편집",
    })
    expect(readFileSync(file, "utf8")).toBe(`\uFEFF${original}`)
    expect(readdirSync(objects.directory)).toEqual([])

    const retry = await open()
    expect(retry.view()).toMatchObject({ conflict: false, dirty: true, edited: "편집" })
    stage("재승인 전")
    const index = join(cwd, ".git", "index")
    const staged = readFileSync(index)
    const confirm = vi.fn(async () => true)
    const saved = await retry.save(1, confirm)
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ edited: "편집" }))
    expect(saved).toMatchObject({ conflict: false, dirty: false, current: "편집" })
    expect(readFileSync(file, "utf8")).toBe("\uFEFF편집")
    expect(readFileSync(index)).toEqual(staged)
  },
)

test("R08-AC3 인덱스를 포함한 이전 버전의 초안은 자동 갱신하지 않고 충돌로 보존한다", async () => {
  const { ctx, drafts, open, file } = setup()
  const { workspaceId, root, generation } = ctx
  const { before, parentIdentity } = await inspectFile(root, relativePath, 1024 * 1024)
  const rootIdentity = root.identity
  const version = hash(
    "sha256",
    JSON.stringify([
      workspaceId,
      rootIdentity,
      relativePath,
      parentIdentity,
      before,
      { git: false },
    ]),
  )
  const key = drafts.save(
    { draftId: randomUUID(), workspaceId, rootIdentity, relativePath, version, revision: 0 },
    { original, edited: "이전 편집", bom: true, generation },
  )
  const recovered = await open()
  expect(recovered.view()).toMatchObject({ conflict: true, dirty: true, edited: "이전 편집" })
  await expect(recovered.text(1)).rejects.toThrow("conflict")
  const confirm = vi.fn(async () => true)
  expect(await recovered.save(1, confirm)).toMatchObject({ conflict: true, dirty: true })
  expect(confirm).not.toHaveBeenCalled()
  expect(drafts.list(workspaceId, rootIdentity)).toEqual([key])
  expect(readFileSync(file, "utf8")).toBe(`\uFEFF${original}`)
})

test("R08-AC3 승인 전 외부에서 편집본과 같은 바이트가 되어도 원본·디스크·편집본을 분리한다", async () => {
  const { open, file, objects } = setup()
  const edited = "바뀜"
  const doc = await open()
  doc.draft(0, edited)
  writeFileSync(file, `\uFEFF${edited}`)
  const confirm = vi.fn(async () => true)
  const conflict = await doc.save(1, confirm)
  expect(conflict).toMatchObject({ dirty: true, conflict: true, original, current: edited, edited })
  expect(confirm).not.toHaveBeenCalled()
  const reopened = await open()
  expect(reopened.view()).toMatchObject({
    dirty: true,
    conflict: true,
    original,
    current: edited,
    edited,
  })
  await expect(reopened.text(1)).rejects.toThrow("conflict")
  expect(readdirSync(objects.directory)).toEqual([])
})

test("R08-AC1 복구한 정확한 버전만 승인 뒤 대화 없이 한 번 게시하고 그 암호문만 완료한다", async () => {
  const { ctx, open, file, db, objects, drafts } = setup()
  const edited = "변경\n둘\n"
  const first = await open()
  first.draft(0, edited)
  const [key] = drafts.list(ctx.workspaceId, ctx.root.identity)
  ctx.generation = randomUUID()
  const doc = await open()
  const confirm = vi.fn(async () => false)
  await expect(doc.save(0, confirm)).rejects.toThrow("stale")
  expect(confirm).not.toHaveBeenCalled()
  await expect(doc.save(1, confirm)).rejects.toThrow("cancelled")
  expect(confirm).toHaveBeenCalledWith(doc.view())
  expect(readdirSync(objects.directory)).toEqual([])
  const saved = await doc.save(1, async () => {
    expect(readFileSync(file, "utf8")).toBe(`\uFEFF${original}`)
    expect(readdirSync(objects.directory)).toEqual([])
    return true
  })
  const result = "변경\r\n둘\n"
  expect(readFileSync(file, "utf8")).toBe(`\uFEFF${result}`)
  expect(saved).toMatchObject({
    original: result,
    current: result,
    edited: result,
    revision: 2,
    dirty: false,
    conflict: false,
  })
  expect(drafts.list(ctx.workspaceId, ctx.root.identity)).toEqual([])
  expect(
    db.prepare("SELECT sessionId,workspaceId,generation,kind,state,intent FROM mutations").all(),
  ).toEqual([
    {
      sessionId: null,
      workspaceId: ctx.workspaceId,
      generation: ctx.generation,
      kind: "editor-save",
      state: "completed",
      intent: JSON.stringify({ kind: "editor-save", draftId: key?.draftId, revision: 1 }),
    },
  ])
  expect((await open()).view().edited).toBe(result)
  expect(() => doc.draft(1, "지연된 요청")).toThrow("stale")
})

test("R08-AC3 같은 작업 위치와 파일만 암호화·CAS 복구하고 세대와 선택 원문을 대조한다", async () => {
  const { ctx, open, drafts, storage, objects } = setup()
  const doc = await open()
  const other = await open()
  const edited = "편집\n둘\n"
  storage.isEncryptionAvailable = () => false
  expect(() => doc.draft(0, edited)).toThrow("disconnected")
  expect(drafts.list(ctx.workspaceId, ctx.root.identity)).toEqual([])
  storage.isEncryptionAvailable = () => true
  const view = doc.draft(0, edited)
  expect(view).toMatchObject({ revision: 1, edited, original, dirty: true, conflict: false })
  expect(() => other.draft(0, "다른 탭")).toThrow("conflict")
  await expect(doc.text(0)).rejects.toThrow("stale")
  expect(await doc.text(1)).toBe("편집\r\n둘\n")
  const generation = ctx.generation
  ctx.generation = randomUUID()
  expect(() => doc.draft(1, "이전 세대")).toThrow("stale")
  const reopened = await open()
  expect(reopened.view()).toEqual({ ...view, handle: expect.not.stringMatching(view.handle) })
  expect(reopened.draft(1, "새 편집")).toMatchObject({ revision: 2, original })
  const [key] = drafts.list(ctx.workspaceId, ctx.root.identity)
  if (!key) throw new Error("missing draft")
  expect(drafts.read(key)).toEqual({ original, edited: "새 편집", generation, bom: true })
  expect(readdirSync(objects.directory)).toEqual([])
})

test("R08-AC1 직접 연 파일도 검색과 같은 보호 경로·다른 작업 위치 경계를 지킨다", async () => {
  const { ctx, cwd, drafts, db } = setup()
  const projects = new Projects(db)
  for (const folder of [".omp", ".pi", "다른 작업"]) {
    mkdirSync(join(cwd, folder))
    writeFileSync(join(cwd, folder, relativePath), "비공개")
    if (folder === "다른 작업") projects.accept(projects.candidate(join(cwd, folder)).candidateId)
    await expect(openDocument(ctx, drafts, `${folder}/${relativePath}`)).rejects.toThrow("denied")
  }
})

test("R08-AC1 대화 없이 기존 UTF-8 파일만 1MiB까지 열고 원문을 읽어도 사본을 남기지 않는다", async () => {
  const { ctx, open, objects, drafts, file } = setup()
  const doc = await open()
  expect(doc.view()).toEqual({
    handle: expect.stringMatching(/^[\da-f-]{36}$/),
    relativePath,
    revision: 0,
    original,
    edited: original,
    current: original,
    bom: true,
    currentBom: true,
    dirty: false,
    conflict: false,
  })
  expect(await doc.text(0)).toBe(original)
  await expect(openDocument(ctx, drafts, "없음")).rejects.toThrow("notFound")
  writeFileSync(file, Buffer.from([0, 1]))
  await expect(open()).rejects.toThrow("unsupported")
  writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 65))
  await expect(open()).rejects.toThrow("unsupported")
  expect(readdirSync(objects.directory)).toEqual([])
})
