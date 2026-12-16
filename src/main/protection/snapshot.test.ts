import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import {
  linkSync,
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
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { gitCommand } from "../git/command"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { type Defer, objectHelper, testPreparedRecovery } from "./object-helper.fixture"
import { Objects } from "./objects"
import { type Context, readRef, saveRef } from "./records"
import { checkpoint, finishCheckpoint, loadCheckpoint } from "./snapshot"
import { fileRef, indexRef } from "./types"

function setup(defer: Defer = onTestFinished) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-snapshot-")))
  defer(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, "작업")
  const data = join(base, "data")
  mkdirSync(cwd)
  mkdirSync(data)
  const root = inspectRoot(cwd)
  const db = openDatabase(data)
  defer(() => db.close())
  db.prepare(`INSERT INTO projects(id,rootKey,displayPath,name,trustedIdentity,sortOrder)
    VALUES('p',?,?,'fixture',?,0)`).run(root.rootKey, cwd, root.identity)
  db.prepare(`INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity)
    VALUES('w','p','local',?,?,?)`).run(root.rootKey, cwd, root.identity)
  db.exec(`INSERT INTO sessions VALUES('s','w'),('other','w');
    INSERT INTO runs(id,sessionId,state,startedAt) VALUES('r','s','running',1)`)
  const ctx: Context = {
    db,
    root,
    repository: undefined,
    objects: new Objects(data, objectHelper),
    projectId: "p",
    workspaceId: "w",
    sessionId: "s",
    generation: "initial",
    helper: objectHelper,
    assertAccess() {},
  }
  return { ctx, cwd, db, data }
}

test("R10-AC1 실행 소유자만 원본을 확정하고 세대 교체 뒤에도 최초 바이트를 검증해 읽는다", async () => {
  const { ctx, cwd, db } = setup()
  const path = join(cwd, "원본")
  const bytes = Buffer.from([0, 255, 13, 10])
  writeFileSync(path, bytes)
  const other = { ...ctx, sessionId: "other" }
  await expect(checkpoint(other, "r")).rejects.toThrow("denied")
  const { id, manifest } = await checkpoint(ctx, "r")
  expect(db.prepare("SELECT state FROM checkpoints WHERE id=?").get(id)?.state).toBe("ready")
  await expect(checkpoint(ctx, "r")).rejects.toThrow("conflict")
  await expect(loadCheckpoint(other, id)).rejects.toThrow("denied")
  writeFileSync(path, "외부 수정")
  const source = await loadCheckpoint({ ...ctx, generation: "new" }, id)
  expect(source).toEqual(manifest)
  expect(source.generation).toBe("initial")
  const file = source.tree.files[0]?.file
  if (!file?.exists) throw new Error("missing original")
  expect(await ctx.objects.get(file.sha256)).toEqual(bytes)
  writeFileSync(join(ctx.objects.directory, file.sha256), "damage")
  await expect(loadCheckpoint(ctx, id)).rejects.toThrow("conflict")
})

test.each(["content", "hardlink", "residue"])(
  "R10-AC1 기준을 확정하기 전 %s 불일치 시 실패 기록만 남긴다",
  async (cause) => {
    const { ctx, cwd, db } = setup()
    const path = join(cwd, "file")
    writeFileSync(path, "before")
    let changed = false
    ctx.assertAccess = () => {
      if (changed || !readdirSync(ctx.objects.directory).length) return
      changed = true
      expect(db.prepare("SELECT state FROM checkpoints").get()?.state).toBe("preparing")
      if (cause === "hardlink") linkSync(path, join(cwd, "alias"))
      if (cause === "content") writeFileSync(path, "change")
    }
    if (cause === "residue")
      writeFileSync(join(cwd, `.omp-desktop-${randomUUID()}.stage`), "unverified")
    await expect(checkpoint(ctx, "r")).rejects.toThrow("conflict")
    expect(db.prepare("SELECT state,sourceRef FROM checkpoints").get()).toEqual({
      state: "failed",
      sourceRef: null,
    })
  },
)

test("R10-AC1 재열람 시 선택 폴더의 Git 경계와 프로젝트 신뢰가 유효해야 한다", async () => {
  const { ctx, cwd, db } = setup()
  const { id } = await checkpoint(ctx, "r")
  mkdirSync(join(cwd, ".git"))
  await expect(loadCheckpoint(ctx, id)).rejects.toThrow("conflict")
  rmSync(join(cwd, ".git"), { recursive: true })
  db.exec("UPDATE projects SET trustedIdentity=NULL")
  await expect(loadCheckpoint(ctx, id)).rejects.toThrow("denied")
})

test("R10-AC1 확정 직전 원본 명세 객체가 손상되면 쓰기 권한을 주지 않는다", async () => {
  const { ctx, db } = setup()
  ctx.assertAccess = () => {
    const [object] = readdirSync(ctx.objects.directory)
    if (object) writeFileSync(join(ctx.objects.directory, object), "corrupt")
  }
  await expect(checkpoint(ctx, "r")).rejects.toThrow("conflict")
  expect(db.prepare("SELECT state,sourceRef FROM checkpoints").get()).toEqual({
    state: "failed",
    sourceRef: null,
  })
})

test("R10-AC1 소유 잠금이 끊긴 뒤에는 ready나 실패 기록도 발급하지 않는다", async () => {
  const { ctx, cwd, db } = setup()
  writeFileSync(join(cwd, "file"), "content")
  ctx.assertAccess = () => {
    if (readdirSync(ctx.objects.directory).length) throw new DesktopError("stale")
  }
  await expect(checkpoint(ctx, "r")).rejects.toThrow("stale")
  expect(db.prepare("SELECT state FROM checkpoints").get()?.state).toBe("preparing")
})

function repository() {
  const fixture = setup()
  const { ctx, cwd } = fixture
  const command = gitCommand(cwd)
  const git = (...args: string[]) =>
    execFileSync(command.executable, [...command.args, ...args], command.options)
  git("init", "-q")
  ctx.repository = ctx.root
  return { ...fixture, git }
}

test("R10-AC1 실제·미체크아웃 gitlink는 배제하고 무시 파일과 별개로 단계별 내용·인덱스를 검증한다", async () => {
  const { ctx, cwd, git } = repository()
  writeFileSync(join(cwd, ".gitignore"), "ignored\n")
  writeFileSync(join(cwd, "ignored"), "untracked")
  writeFileSync(join(cwd, "file"), "staged")
  git("add", "file")
  writeFileSync(join(cwd, "file"), "working")
  for (const name of ["module", "missing/submodule"]) {
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${name}`)
  }
  mkdirSync(join(cwd, "module"))
  writeFileSync(join(cwd, "module", "outside"), "private")
  const indexPath = join(cwd, ".git", "index")
  const original = readFileSync(indexPath)
  const { id, manifest } = await checkpoint(ctx, "r")
  expect(manifest.tree.files.map((item) => item.relativePath)).toEqual([
    ".gitignore",
    "file",
    "ignored",
  ])
  expect(manifest.tree.excluded).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ relativePath: "module", reason: "repository" }),
      expect.objectContaining({
        relativePath: "missing/submodule",
        reason: "repository",
        identity: null,
      }),
    ]),
  )
  const { index } = await loadCheckpoint(ctx, id)
  if (!index.git || !index.index.exists || !index.entries[0]?.blob) throw new Error("missing index")
  const staged = join(ctx.objects.directory, index.entries[0].blob)
  expect(readFileSync(staged).toString()).toBe("staged")
  writeFileSync(staged, "damage")
  await expect(loadCheckpoint(ctx, id)).rejects.toThrow("conflict")
  writeFileSync(staged, "staged")
  writeFileSync(join(ctx.objects.directory, index.index.sha256), "damage")
  await expect(loadCheckpoint(ctx, id)).rejects.toThrow("conflict")
  expect(readFileSync(indexPath)).toEqual(original)
})

test("R10-AC1 실행 중 색인에서 gitlink를 제거해도 최초 제외 경계 안으로 들어가지 않는다", async () => {
  const { ctx, cwd, db, git } = repository()
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},module`)
  mkdirSync(join(cwd, "module"))
  writeFileSync(join(cwd, "module", "private"), "not part of workspace")
  const { id } = await checkpoint(ctx, "r")
  git("update-index", "--force-remove", "module")
  await finishCheckpoint(ctx, id, false)
  expect(db.prepare("SELECT relativePath FROM changes").all()).toEqual([{ relativePath: "module" }])
  await expect(ctx.objects.get(hash("sha256", "not part of workspace"))).rejects.toThrow("io")
})

test.each([
  "다른 세션",
  "다른 실행",
  "다른 루트 정체",
  "상위 경로",
  "절대 경로",
  "잘못된 부모 정체",
  "대소문자 별칭",
  "중첩 저장소 진입",
  "제외 사유를 reserved로 변경",
] as const)(
  "R10-AC1 해시가 유효해도 잘못된 소유·상위 경로·별칭·제외 경계의 원본을 신뢰하지 않는다: %s",
  async (cause) => {
    const { ctx, db, cwd } = setup()
    mkdirSync(join(cwd, "dir"))
    writeFileSync(join(cwd, "dir", "file"), "stored")
    mkdirSync(join(cwd, "nested"))
    mkdirSync(join(cwd, "nested", ".git"))
    const { id, manifest } = await checkpoint(ctx, "r")
    const { files, excluded } = manifest.tree
    const item = files[0]
    if (!item || !excluded[0]) throw new Error("missing fixture")
    switch (cause) {
      case "다른 세션":
        manifest.sessionId = "other"
        break
      case "다른 실행":
        manifest.runId = "other"
        break
      case "다른 루트 정체":
        manifest.rootIdentity = "1:1"
        break
      case "상위 경로":
        item.relativePath = "../file"
        break
      case "절대 경로":
        item.relativePath = "/file"
        item.parentIdentity = ctx.root.identity
        break
      case "잘못된 부모 정체":
        item.parentIdentity = ctx.root.identity
        break
      case "대소문자 별칭":
        files.push({ ...item, relativePath: "dir/File" })
        break
      case "중첩 저장소 진입":
        if (excluded[0].identity === null) throw new Error("missing nested identity")
        item.relativePath = "nested/file"
        item.parentIdentity = excluded[0].identity
        break
      case "제외 사유를 reserved로 변경":
        excluded[0].reason = "reserved"
        break
    }
    const ref = await saveRef(ctx, manifest)
    db.prepare("UPDATE checkpoints SET sourceRef=? WHERE id=?").run(ref, id)
    await expect(loadCheckpoint(ctx, id)).rejects.toBeInstanceOf(DesktopError)
  },
)

test("R10-AC1 같은 작업 위치의 다른 세션에 미해결 기록이 있으면 새 실행을 거절한다", async () => {
  const { ctx, db } = setup()
  db.prepare(`INSERT INTO mutations(id, sessionId, workspaceId, kind, generation, ordinal, relativePath, rootIdentity,
    parentIdentity, indexRef, preRef, expectedRef, intent, stagedName, detachedName, state, createdAt)
    VALUES(?, NULL, 'w', 'editor-save', 'previous', 0, 'original', ?, ?, 'damaged','damaged','damaged',
    '{}','stage','held','conflict',1)`).run(randomUUID(), ctx.root.identity, ctx.root.identity)
  await expect(checkpoint(ctx, "r")).rejects.toThrow("conflict")
  expect(db.prepare("SELECT id FROM checkpoints").get()).toBeUndefined()
})

test("R10-AC1 중단 후 세대 교체 시 원본과 실제 생성·삭제·수정만 보존하고 재처리로 바꾸지 않는다", async () => {
  const { ctx, cwd, db } = setup()
  writeFileSync(join(cwd, "old"), "")
  writeFileSync(join(cwd, "same"), "untouched")
  writeFileSync(join(cwd, "edit"), "before")
  const { id, manifest } = await checkpoint(ctx, "r")
  rmSync(join(cwd, "old"))
  writeFileSync(join(cwd, "new"), "")
  writeFileSync(join(cwd, "edit"), "after")
  const next = { ...ctx, generation: "reopened" }
  await expect(finishCheckpoint(next, id, true)).rejects.toThrow("stale")
  db.exec("UPDATE runs SET state='interrupted',endedAt=2")
  await expect(finishCheckpoint(next, id, false)).rejects.toThrow("stale")
  await finishCheckpoint(next, id, true)
  expect(db.prepare("SELECT state FROM checkpoints").get()?.state).toBe("interrupted")
  expect(await loadCheckpoint(next, id)).toEqual(manifest)
  writeFileSync(join(cwd, "edit"), "later")
  await finishCheckpoint(next, id, true)
  const changes = db
    .prepare("SELECT * FROM changes WHERE checkpointId=? ORDER BY relativePath")
    .all(id)
  const files = []
  for (const row of changes) {
    const before = await readRef(ctx, String(row.beforeRef), fileRef)
    const after = await readRef(ctx, String(row.afterRef), fileRef)
    files.push([
      row.relativePath,
      row.attribution,
      before.exists ? (await ctx.objects.get(before.sha256)).toString() : null,
      after.exists ? (await ctx.objects.get(after.sha256)).toString() : null,
    ])
    expect(await readRef(ctx, String(row.indexBefore), indexRef)).toEqual({ git: false })
    expect(row.indexAfter).toBe(row.indexBefore)
  }
  expect(files).toEqual([
    ["edit", "unknown", "before", "after"],
    ["new", "unknown", null, ""],
    ["old", "unknown", "", null],
  ])
})

test("R10-AC1 종료할 때 하드링크가 된 원본을 삭제로 기록하지 않는다", async () => {
  const { ctx, cwd, db } = setup()
  const path = join(cwd, "file")
  writeFileSync(path, "original")
  const { id } = await checkpoint(ctx, "r")
  linkSync(path, join(cwd, "alias"))
  await expect(finishCheckpoint(ctx, id, false)).rejects.toThrow("conflict")
  expect(db.prepare("SELECT state FROM checkpoints").get()?.state).toBe("ready")
  expect(db.prepare("SELECT * FROM changes").get()).toBeUndefined()
  expect(readFileSync(path, "utf8")).toBe("original")
})

test("R10-AC2 작업 파일이 같아도 인덱스만 바뀐 경로의 최초·최종 단계 원본을 보존한다", async () => {
  const { ctx, cwd, db, git } = repository()
  const file = join(cwd, "file")
  const indexPath = join(cwd, ".git", "index")
  writeFileSync(file, "original stage")
  git("add", "file")
  const original = readFileSync(indexPath)
  writeFileSync(file, "current")
  const { id } = await checkpoint(ctx, "r")
  git("add", "file")
  const next = readFileSync(indexPath)
  await finishCheckpoint(ctx, id, false)
  const row = db
    .prepare("SELECT * FROM changes WHERE checkpointId=? AND relativePath='file'")
    .get(id)
  if (!row) throw new Error("missing staged change")
  expect(row.beforeRef).toBe(row.afterRef)
  expect(row.attribution).toBe("unknown")
  const before = await readRef(ctx, String(row.indexBefore), indexRef)
  const after = await readRef(ctx, String(row.indexAfter), indexRef)
  if (!before.git || !before.index.exists || !after.git || !after.index.exists)
    throw new Error("missing original")
  expect(await ctx.objects.get(before.index.sha256)).toEqual(original)
  expect(await ctx.objects.get(after.index.sha256)).toEqual(next)
  expect(readFileSync(indexPath)).toEqual(next)
  expect(readFileSync(file, "utf8")).toBe("current")
})

testPreparedRecovery(
  "R10-AC1 완료 영수증의 연속성으로만 AI에 귀속하고 중간·최종 외부 편집을 분리한다",
  async (defer, time) => {
    const { ctx, cwd, db } = setup(defer)
    const files = ["owned", "between", "later"]
    for (const name of files) writeFileSync(join(cwd, name), "base")
    time.next("checkpoint")
    const { id: checkpointId, manifest } = await checkpoint(ctx, "r")
    time.next("build")
    const index = await saveRef(ctx, manifest.index)
    async function write(name: string, body: string) {
      const id = randomUUID()
      const actor = {
        kind: "ai-write",
        checkpointId,
        runId: "r",
        toolCallId: randomUUID(),
        callId: randomUUID(),
        argsHash: hash("sha256", body),
      }
      const pre = fileRef.parse(await ctx.objects.capture(ctx.root, name))
      const path = join(cwd, name)
      const stage = `.omp-desktop-${id}.stage`
      const held = `.omp-desktop-${id}.held`
      writeFileSync(join(cwd, stage), body)
      renameSync(path, join(cwd, held))
      renameSync(join(cwd, stage), path)
      rmSync(join(cwd, held))
      const observed = fileRef.parse(await ctx.objects.capture(ctx.root, name))
      if (!observed.exists) throw new Error("missing write")
      const expected = { exists: true, sha256: hash("sha256", body), size: Buffer.byteLength(body) }
      db.prepare(`INSERT INTO mutations(id,sessionId,workspaceId,kind,checkpointId,runId,generation,toolCallId,
        ordinal,relativePath,rootIdentity,parentIdentity,indexRef,preRef,expectedRef,observedRef,intent,stagedName,
        detachedName,stagedIdentity,state,createdAt) VALUES(?,'s','w','ai-write',?,'r','initial',?,0,?,?,?,?,?,?,?,?,?,?,?,'completed',?)`).run(
        id,
        checkpointId,
        actor.toolCallId,
        name,
        ctx.root.identity,
        ctx.root.identity,
        index,
        await saveRef(ctx, pre),
        await saveRef(ctx, expected),
        await saveRef(ctx, observed),
        JSON.stringify(actor),
        stage,
        held,
        observed.identity,
        Date.now(),
      )
    }
    for (const name of files) await write(name, "first")
    writeFileSync(join(cwd, "between"), "external")
    time.next("build")
    for (const name of files) await write(name, "second")
    writeFileSync(join(cwd, "later"), "external")
    return { ctx, db, checkpointId, manifest }
  },
  async ({ ctx, db, checkpointId, manifest }, time) => {
    time.next("finish-checkpoint")
    await finishCheckpoint(ctx, checkpointId, false)
    expect(
      db.prepare("SELECT relativePath,attribution FROM changes ORDER BY relativePath").all(),
    ).toEqual([
      { relativePath: "between", attribution: "mixed" },
      { relativePath: "later", attribution: "mixed" },
      { relativePath: "owned", attribution: "ai" },
    ])
    time.next("verify-original")
    expect(await loadCheckpoint(ctx, checkpointId)).toEqual(manifest)
    const ref = await saveRef(ctx, { ...manifest, generation: "different" })
    db.prepare("UPDATE checkpoints SET sourceRef=? WHERE id=?").run(ref, checkpointId)
    await expect(loadCheckpoint(ctx, checkpointId)).rejects.toThrow("conflict")
  },
)
