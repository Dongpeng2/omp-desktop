import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { gitCommand } from "../git/command"
import { inspectRoot } from "../paths"
import { captureIndex } from "./git-index"
import type { History } from "./history"
import { objectHelper } from "./object-helper.fixture"
import { Objects, safeFile } from "./objects"
import { plan, selectedWrites } from "./plan"
import { type Context, saveRef } from "./records"

function setup() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-plan-")))
  const cwd = join(base, "작업")
  const data = join(base, "data")
  mkdirSync(cwd)
  mkdirSync(data)
  const root = inspectRoot(cwd)
  const db = openDatabase(data)
  onTestFinished(() => {
    db.close()
    rmSync(base, { recursive: true, force: true })
  })
  db.prepare(`INSERT INTO projects(id,rootKey,displayPath,name,trustedIdentity,sortOrder)
    VALUES('p',?,?,'fixture',?,0)`).run(root.rootKey, cwd, root.identity)
  db.prepare(`INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity)
    VALUES('w','p','local',?,?,?)`).run(root.rootKey, cwd, root.identity)
  db.exec("INSERT INTO sessions VALUES('s','w')")
  const objects = new Objects(data, objectHelper)
  const ctx: Context = {
    root,
    db,
    objects,
    repository: undefined,
    projectId: "p",
    workspaceId: "w",
    sessionId: "s",
    generation: randomUUID(),
    helper: objectHelper,
    assertAccess() {},
  }
  const checkpointId = randomUUID()
  const history: History = {
    sourceId: checkpointId,
    checkpointId,
    runId: randomUUID(),
    excluded: [],
    undo: false,
    indexBefore: { git: false },
    indexAfter: { git: false },
    files: [],
  }
  async function change(relativePath: string, before: Buffer | null, after: Buffer | null) {
    const path = join(cwd, relativePath)
    const { parentIdentity } = await safeFile(root, relativePath)
    async function capture(bytes: Buffer | null) {
      if (bytes === null) rmSync(path, { force: true })
      else writeFileSync(path, bytes)
      return objects.capture(root, relativePath)
    }
    history.files.push({
      relativePath,
      parentIdentity,
      before: await capture(before),
      after: await capture(after),
      steps: [{ id: randomUUID(), before, after, owned: true }],
    })
    return path
  }
  return { ctx, cwd, history, change }
}

test("R10-AC3 편집기로 막힌 경로에서 파일과 블록을 직접 선택해도 쓸 수 없다", async () => {
  const { ctx, history, change } = setup()
  await change("note", Buffer.from("before"), Buffer.from("after"))
  ctx.db.prepare("INSERT INTO openEditor VALUES (?, 'NOTE')").run(ctx.root.identity)
  const preview = await plan(ctx, history)
  for (const block of ["file", preview.files[0]?.comparison.blocks[0]?.id ?? ""]) {
    expect(block).not.toBe("")
    const choice = { id: randomUUID(), relativePath: "note", block }
    expect(() => selectedWrites(preview, randomUUID(), [choice])).toThrow("conflict")
  }
})

test("R10-AC2 비Git 현재본을 별도 보존하고 외부 편집과 겹치지 않는 블록만 제안한다", async () => {
  const { ctx, history, change } = setup()
  const path = await change("기록", Buffer.from("원문\r\n고정\n끝"), Buffer.from("AI\r\n고정\n끝"))
  const current = Buffer.from("AI\r\n고정\n외부")
  writeFileSync(path, current)
  const preview = await plan(ctx, history)
  expect(preview.index).toEqual({ git: false })
  const [file] = preview.files
  expect(file).toMatchObject({
    relativePath: "기록",
    parentIdentity: ctx.root.identity,
    bytes: current,
    comparison: { file: false, blocks: [{ eligible: true, before: "원문\r\n", after: "AI\r\n" }] },
  })
  if (!file?.current.exists) throw new Error("missing current evidence")
  expect(await ctx.objects.get(file.current.sha256)).toEqual(current)
  expect(isDeepStrictEqual(preview, await plan(ctx, history))).toBe(true)
  expect(readFileSync(path)).toEqual(current)
  writeFileSync(path, "다른 편집\r\n고정\n외부")
  const fresh = await plan(ctx, history)
  expect(isDeepStrictEqual(preview, fresh)).toBe(false)
  expect(fresh.files[0]?.comparison.blocks[0]?.eligible).toBe(false)
})

test("R10-AC2 두 호출의 선택 블록을 함께 되돌려도 중간과 이후 외부 수정은 남긴다", async () => {
  const { ctx, history, change } = setup()
  const before = Buffer.from("가\n1\n나\n2\n다\n3\n라")
  const first = Buffer.from("A\n1\n나\n2\n다\n3\n라")
  const external = Buffer.from("A\n1\n외부\n2\n다\n3\n라")
  const last = Buffer.from("A\n1\n외부\n2\nC\n3\n라")
  const current = Buffer.from("A\n1\n외부\n2\nC\n3\n최신")
  const path = await change("기록", before, last)
  const [file] = history.files
  if (!file) throw new Error("missing history")
  await ctx.objects.put(first)
  await ctx.objects.put(external)
  file.steps = [
    { id: randomUUID(), before, after: first, owned: true },
    { id: randomUUID(), before: external, after: last, owned: true },
  ]
  writeFileSync(path, current)
  const preview = await plan(ctx, history)
  const [target] = preview.files
  if (!target) throw new Error("missing preview")
  const choices = target.comparison.blocks.map(({ id }) => ({
    id: randomUUID(),
    relativePath: "기록",
    block: id,
  }))
  const [one] = selectedWrites(preview, randomUUID(), choices.slice(0, 1))
  expect(one?.after).toEqual(Buffer.from("가\n1\n외부\n2\nC\n3\n최신"))
  const both = selectedWrites(preview, randomUUID(), choices)
  expect(both).toMatchObject([
    {
      actor: {
        kind: "restore",
        sourceId: history.sourceId,
        checkpointId: history.checkpointId,
        changeIds: choices.map(({ id }) => id),
      },
      relativePath: "기록",
      parentIdentity: ctx.root.identity,
      before: target.current,
      after: Buffer.from("가\n1\n외부\n2\n다\n3\n최신"),
      index: { git: false },
    },
  ])
  expect(readFileSync(path)).toEqual(current)
})

test("R10-AC3 중복·위조 ID, 잘못된 파일/블록 조합, 이미 겹친 선택을 거부한다", async () => {
  const { ctx, history, change } = setup()
  const path = await change("a", Buffer.from("이전"), Buffer.from("수정"))
  await change("b", Buffer.from("원래"), Buffer.from("변경"))
  const preview = await plan(ctx, history)
  const id = preview.files[0]?.comparison.blocks[0]?.id
  if (!id) throw new Error("missing block")
  const file = { id: randomUUID(), relativePath: "a", block: "file" }
  const block = { ...file, id: randomUUID(), block: id }
  for (const choices of [
    [],
    [{ ...file, id: "not-uuid" }],
    [file, { ...file, relativePath: "b" }],
    [block, { ...block, id: randomUUID() }],
    [file, block],
    [file, { ...block, relativePath: "missing" }],
    [{ ...block, relativePath: "b" }],
    [{ ...file, relativePath: "A" }],
  ])
    expect(() => selectedWrites(preview, randomUUID(), choices)).toThrow(/invalid|conflict/)
  writeFileSync(path, "같은 줄 외부 수정")
  const changed = await plan(ctx, history)
  expect(() => selectedWrites(changed, randomUUID(), [block])).toThrow("conflict")
  expect(() => selectedWrites(changed, randomUUID(), [file])).toThrow("conflict")
})

test("R10-AC4 빈 파일 생성과 삭제를 한 복원 취소로 구별하며 같은 바이트의 교체본을 삭제하지 않는다", async () => {
  const { ctx, cwd, history, change } = setup()
  const created = await change("생성", null, Buffer.alloc(0))
  const removed = await change("삭제", Buffer.alloc(0), null)
  const source = { ...history, undo: true, sourceId: randomUUID() }
  const preview = await plan(ctx, source)
  const choices = ["생성", "삭제"].map((relativePath) => ({
    relativePath,
    id: randomUUID(),
    block: "file",
  }))
  const previewId = randomUUID()
  const writes = selectedWrites(preview, previewId, choices)
  expect(writes[0]?.actor).toMatchObject({ restoreId: previewId })
  const owner = writes[0]?.actor
  if (owner?.kind !== "restore-undo") throw new Error("not an undo")
  expect(owner.restoreId).not.toBe(source.sourceId)
  expect(writes).toMatchObject(
    choices.map(({ id, relativePath }, i) => ({
      relativePath,
      before: { exists: i === 0 },
      after: i === 0 ? null : Buffer.alloc(0),
      actor: {
        kind: "restore-undo",
        sourceId: source.sourceId,
        checkpointId: source.checkpointId,
        restoreId: owner.restoreId,
        changeIds: [id],
      },
    })),
  )
  expect(selectedWrites(preview, randomUUID(), choices)[0]?.actor).not.toEqual(owner)
  expect(existsSync(removed)).toBe(false)
  renameSync(created, join(cwd, "이동"))
  writeFileSync(created, "")
  await expect(plan(ctx, source)).rejects.toThrow("conflict")
  expect(readFileSync(created)).toEqual(Buffer.alloc(0))
})

async function gitSetup() {
  const fixture = setup()
  const { ctx, cwd, history } = fixture
  const { executable, args, options } = gitCommand(cwd)
  const git = (...extra: string[]) => execFileSync(executable, [...args, ...extra], options)
  git("init", "-q")
  ctx.repository = ctx.root
  history.indexBefore = history.indexAfter = await captureIndex(ctx.root, ctx.root, ctx.objects)
  return { ...fixture, git }
}

test("R10-AC2 나중에 Stage한 버전을 그대로 사용하되 새 gitlink 안의 파일은 제외한다", async () => {
  const { ctx, cwd, history, change, git } = await gitSetup()
  mkdirSync(join(cwd, "sub"))
  const path = await change("sub/doc", Buffer.from("base"), Buffer.from("AI"))
  writeFileSync(path, "staged")
  git("add", "sub/doc")
  writeFileSync(path, "AI")
  const index = join(cwd, ".git", "index")
  const raw = readFileSync(index)
  const preview = await plan(ctx, history)
  const [write] = selectedWrites(preview, randomUUID(), [
    { id: randomUUID(), relativePath: "sub/doc", block: "file" },
  ])
  if (!write?.index.git || !write.index.index.exists) throw new Error("missing Git evidence")
  expect(await ctx.objects.get(write.index.index.sha256)).toEqual(raw)
  const blob = write.index.entries[0]?.blob
  if (!blob) throw new Error("missing staged blob")
  expect(await ctx.objects.get(blob)).toEqual(Buffer.from("staged"))
  expect(write.after).toEqual(Buffer.from("base"))
  expect(readFileSync(index)).toEqual(raw)
  expect(readFileSync(path)).toEqual(Buffer.from("AI"))
  git("update-index", "--force-remove", "sub/doc")
  git("update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},sub`)
  await expect(plan(ctx, history)).rejects.toThrow("conflict")
})

test.each(["파일", "Stage"])("R10-AC3 미리보기 수집 도중 %s 변경을 거부한다", async (kind) => {
  const { ctx, cwd, history, change, git } = await gitSetup()
  const first = await change("first", Buffer.from("base"), Buffer.from("initial"))
  const second = await change("second", Buffer.from("before"), Buffer.from("after"))
  writeFileSync(second, "external")
  const saved = join(ctx.objects.directory, hash("sha256", "external"))
  let changed = false
  ctx.assertAccess = () => {
    if (changed || !existsSync(saved)) return
    changed = true
    if (kind === "Stage") git("add", "first")
    else writeFileSync(first, "latest")
  }
  await expect(plan(ctx, history)).rejects.toThrow("conflict")
  expect(changed).toBe(true)
  if (kind === "Stage") expect(existsSync(join(cwd, ".git", "index"))).toBe(true)
  else expect(readFileSync(first)).toEqual(Buffer.from("latest"))
})

test("R10-AC4 미해결 쓰기 저널이 생기면 확인된 변경도 새 복원 대상으로 발급하지 않는다", async () => {
  const { ctx, history, change } = setup()
  await change("문서", Buffer.from("base"), Buffer.from("AI"))
  const id = randomUUID()
  const [file] = history.files
  if (!file) throw new Error("missing history")
  const bytes = Buffer.from("저장 중")
  const next = { exists: true, sha256: await ctx.objects.put(bytes), size: bytes.length }
  ctx.db
    .prepare(`INSERT INTO mutations(id,sessionId,workspaceId,kind,generation,ordinal,relativePath,
    rootIdentity,parentIdentity,indexRef,preRef,expectedRef,intent,stagedName,detachedName,state,createdAt)
    VALUES(?,NULL,'w','editor-save',?,0,'문서',?,?,?,?,?,?,?,?,'pending',1)`)
    .run(
      id,
      ctx.generation,
      ctx.root.identity,
      file.parentIdentity,
      await saveRef(ctx, history.indexAfter),
      await saveRef(ctx, file.after),
      await saveRef(ctx, next),
      JSON.stringify({ kind: "editor-save", draftId: randomUUID(), revision: 1 }),
      `.omp-desktop-${id}.stage`,
      `.omp-desktop-${id}.held`,
    )
  await expect(plan(ctx, history)).rejects.toThrow("conflict")
})

test("R10-AC3 삭제 파일의 부모가 바뀌거나 정션이 되면 새 파일 복원을 거절한다", async () => {
  const { ctx, cwd, history, change } = setup()
  const parent = join(cwd, "parent")
  const moved = join(cwd, "moved")
  mkdirSync(parent)
  await change("parent/file", Buffer.from("deleted"), null)
  renameSync(parent, moved)
  mkdirSync(parent)
  await expect(plan(ctx, history)).rejects.toThrow("conflict")
  renameSync(parent, join(cwd, "other"))
  symlinkSync(moved, parent, "junction")
  await expect(plan(ctx, history)).rejects.toThrow("denied")
  expect(existsSync(join(moved, "file"))).toBe(false)
})

test("R10-AC3 같은 빈 인덱스라도 저장소가 교체되거나 신뢰가 철회되면 중단한다", async () => {
  const { ctx, cwd, history, change, git } = await gitSetup()
  await change("파일", null, Buffer.from("신규"))
  renameSync(join(cwd, ".git"), join(cwd, "이전"))
  git("init", "-q")
  await expect(plan(ctx, history)).rejects.toThrow("conflict")
  ctx.db.exec("UPDATE projects SET trustedIdentity=NULL")
  await expect(plan(ctx, history)).rejects.toThrow("denied")
})
