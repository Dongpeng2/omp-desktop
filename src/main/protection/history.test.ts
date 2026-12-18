import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { gitCommand } from "../git/command"
import { DesktopError } from "../ipc"
import { RulePreview } from "../omp/project-rules"
import { inspectRoot } from "../paths"
import { compareBlocks, restoreBlocks } from "./blocks"
import { history } from "./history"
import {
  afterMutations,
  type Defer,
  objectHelper as helper,
  testMutation,
} from "./object-helper.fixture"
import { Objects, safeFile } from "./objects"
import { type Context, saveRef, type Write } from "./records"
import { Recovery } from "./recovery"
import { checkpoint, finishCheckpoint } from "./snapshot"
import { publish } from "./writer"

let suite: string

function setup(defer: Defer = onTestFinished) {
  const base = mkdtempSync(join(suite, "case-"))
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
    INSERT INTO sessionIndex(sessionId,storeKey,ompSessionId,title,pinned,sortOrder,lastOpenedAt)
      SELECT id,'store',id,'test',0,0,1 FROM sessions;
    INSERT INTO runs(id,sessionId,state,startedAt) VALUES('r','s','running',1)`)
  const ctx: Context = {
    db,
    root,
    repository: undefined,
    objects: new Objects(data, helper),
    helper,
    projectId: "p",
    workspaceId: "w",
    sessionId: "s",
    generation: "initial",
    assertAccess() {},
  }
  async function start() {
    const { id, manifest } = await checkpoint(ctx, "r")
    async function write(relativePath: string, after: Buffer | null, actor?: Write["actor"]) {
      const owner = actor?.kind === "editor-save" ? { ...ctx, sessionId: null } : ctx
      const [receipt] = await publish(owner, [
        {
          actor: actor ?? {
            kind: "ai-write",
            checkpointId: id,
            runId: "r",
            toolCallId: randomUUID(),
            callId: randomUUID(),
            argsHash: hash("sha256", after ?? "delete"),
          },
          relativePath,
          parentIdentity: (await safeFile(root, relativePath)).parentIdentity,
          before: await ctx.objects.capture(root, relativePath),
          after,
          index: manifest.index,
        },
      ])
      return receipt
    }
    async function finish(interrupted = false) {
      db.prepare("UPDATE runs SET state=?,endedAt=?").run(
        interrupted ? "interrupted" : "completed",
        Date.now(),
      )
      await finishCheckpoint(ctx, id, interrupted)
      ctx.generation = randomUUID()
    }
    return { id, write, finish }
  }
  return { ctx, db, cwd, start }
}

describe.runIf(process.platform === "win32" && process.arch === "x64")("R10 · 복원 근거", () => {
  beforeAll(() => {
    suite = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-history-")))
  })
  afterMutations(() => rmSync(suite, { recursive: true, force: true }))

  test("사용자가 확인한 블록만 되돌리고 취소한 결정과 이전 세대 미리보기는 다시 쓰지 않는다", async () => {
    const { ctx, cwd, start } = setup()
    const path = join(cwd, "선택.txt")
    writeFileSync(path, "a\nx\ny\nz\nb\n")
    const { id, write, finish } = await start()
    await write("선택.txt", Buffer.from("외부 아님\nx\ny\nz\n다른 변경\n"))
    await finish()
    let reject = true
    const recovery = new Recovery(
      async (prompt) => {
        expect(prompt.destructive).toBe(true)
        expect(prompt.fields).toContainEqual(expect.objectContaining({ value: cwd }))
        expect(prompt.fields.some((f) => f.value.includes("선택.txt"))).toBe(true)
        if (reject) throw new DesktopError("cancelled")
      },
      () => true,
    )
    let view = await recovery.preview(ctx, id)
    const blockId = () => view.changes[0]?.blocks[0]?.id ?? ""
    expect(view.changes[0]?.blocks).toHaveLength(2)
    await expect(recovery.restore(ctx, view.previewId, [blockId()])).rejects.toThrow("cancelled")
    expect(readFileSync(path, "utf8")).toBe("외부 아님\nx\ny\nz\n다른 변경\n")
    reject = false
    await expect(recovery.restore(ctx, view.previewId, [blockId()])).rejects.toThrow("stale")
    view = await recovery.preview(ctx, id)
    ctx.generation = randomUUID()
    await expect(recovery.restore(ctx, view.previewId, [blockId()])).rejects.toThrow("stale")
    view = await recovery.preview(ctx, id)
    const applied = await recovery.restore(ctx, view.previewId, [blockId()])
    expect(applied).toMatchObject({ applied: ["선택.txt"], conflicts: [] })
    expect(readFileSync(path, "utf8")).toBe("a\nx\ny\nz\n다른 변경\n")
    await expect(recovery.restore(ctx, view.previewId, [blockId()])).rejects.toThrow("stale")
    const { items } = await recovery.list(ctx)
    const undo = items.find((item) => item.kind === "undo")
    const back = await recovery.preview(ctx, undo?.id ?? "")
    expect(back.undo).toBe(true)
    await recovery.restore(ctx, back.previewId, [back.changes[0]?.id ?? ""])
    expect(readFileSync(path, "utf8")).toBe("외부 아님\nx\ny\nz\n다른 변경\n")
  })

  testMutation(
    "R10-AC3 확인 중 외부 편집이 겹치면 모두 멈추고 재승인한 비충돌 블록만 복원한다",
    10_000,
    async (signal, defer) => {
      const { ctx, cwd, start } = setup(defer)
      const { executable, args, options } = gitCommand(cwd)
      execFileSync(executable, [...args, "init", "-q"], options)
      ctx.repository = ctx.root
      const path = join(cwd, "edit")
      const staged = Buffer.from("첫째\n기준\n셋째\n끝")
      writeFileSync(path, staged)
      execFileSync(executable, [...args, "add", "edit"], options)
      const indexPath = join(cwd, ".git", "index")
      const index = readFileSync(indexPath)
      const before = Buffer.from("첫째\n사용자\r\n셋째\n끝")
      const ai = Buffer.from("AI1\n사용자\r\nAI3\n끝")
      const external = Buffer.from("외부1\n사용자\r\nAI3\n외부4")
      writeFileSync(path, before)
      const { id, write, finish } = await start()
      signal.throwIfAborted()
      await write("edit", ai)

      const copies = [staged, index, before, ai]
      async function preserved(current: Buffer) {
        expect(readFileSync(path)).toEqual(current)
        expect(readFileSync(indexPath)).toEqual(index)
        for (const bytes of copies)
          expect(await ctx.objects.get(hash("sha256", bytes))).toEqual(bytes)
      }
      await preserved(ai)
      await finish(true)
      await preserved(ai)

      let approvals = 0
      const recovery = new Recovery(
        async ({ fields }) => {
          signal.throwIfAborted()
          expect(fields[1]?.value).toBe("edit")
          if (++approvals === 1) writeFileSync(path, external)
        },
        () => true,
      )
      const initial = await recovery.preview(ctx, id)
      const selected = initial.changes[0]?.blocks.map((b) => b.id ?? "") ?? []
      expect(selected).toHaveLength(2)
      await expect(recovery.restore(ctx, initial.previewId, selected)).rejects.toThrow("conflict")
      await preserved(external)
      expect(await recovery.list(ctx)).toMatchObject({
        items: [{ id, interrupted: true }],
        interruptions: [],
      })

      const fresh = await recovery.preview(ctx, id)
      expect(fresh.conflicts).toEqual(["edit"])
      const [change] = fresh.changes
      expect(change).toMatchObject({
        beforeText: before.toString(),
        afterText: ai.toString(),
        currentText: external.toString(),
        blocks: [{ after: "AI1\n" }, { after: "AI3\n" }],
      })
      expect(change?.id).toBeUndefined()
      expect(change?.blocks[0]?.id).toBeUndefined()
      copies.push(external)
      await preserved(external)
      const safe = change?.blocks[1]?.id ?? ""
      const result = await recovery.restore(ctx, fresh.previewId, [safe])
      expect(approvals).toBe(2)
      expect(result).toEqual({ applied: ["edit"], skipped: [], conflicts: [] })
      await preserved(Buffer.from("외부1\n사용자\r\n셋째\n외부4"))
    },
  )

  test("R10-AC3 편집 중인 경로만 비교로 제한하고, 확인 중 점유가 풀리면 다시 비교한다", async () => {
    const { ctx, db, cwd, start } = setup()
    mkdirSync(join(cwd, "src"))
    const { id, write, finish } = await start()
    await write("src/Mix.txt", Buffer.from("from AI"))
    await write("safe.txt", Buffer.from("added"))
    await finish()
    db.prepare("INSERT INTO openEditor VALUES (?, 'SRC/MIX.TXT')").run(ctx.root.identity)
    const recovery = new Recovery(
      async () => {
        db.exec("DELETE FROM openEditor")
      },
      () => false,
    )
    const view = await recovery.preview(ctx, id)
    expect(view.conflicts).toEqual(["src/Mix.txt"])
    const locked = view.changes.find((item) => item.path === "src/Mix.txt")
    expect(locked).toMatchObject({ editorBlocked: true, currentText: "from AI" })
    expect(locked?.id).toBeUndefined()
    const safe = view.changes.find((item) => item.path === "safe.txt")
    await expect(recovery.restore(ctx, view.previewId, [safe?.id ?? ""])).rejects.toThrow(
      "conflict",
    )
    expect(readFileSync(join(cwd, "safe.txt"), "utf8")).toBe("added")
    const fresh = await recovery.preview(ctx, id)
    expect(fresh.conflicts).toEqual([])
    expect(fresh.changes.find((item) => item.path === "src/Mix.txt")?.id).toBeTruthy()
  })
  test("복원 확인 중 두 번째 파일에 미저장 편집본이 생기면 첫 파일도 바꾸지 않는다", async () => {
    const { ctx, cwd, start } = setup()
    const { id, write, finish } = await start()
    await write("first", Buffer.from("added"))
    await write("문서.md", Buffer.from("from AI"))
    await finish()
    const recovery = new Recovery(
      async () => {
        ctx.db
          .prepare(
            "INSERT INTO editorDrafts VALUES ('keep',?,?,'문서.md','문서.MD','v1',1,X'FF',10)",
          )
          .run(ctx.workspaceId, ctx.root.identity)
      },
      () => false,
    )
    const view = await recovery.preview(ctx, id)
    const ids = view.changes.map((c) => c.id ?? "")
    await expect(recovery.restore(ctx, view.previewId, ids)).rejects.toThrow("conflict")
    expect(readFileSync(join(cwd, "first"), "utf8")).toBe("added")
    expect(readFileSync(join(cwd, "문서.md"), "utf8")).toBe("from AI")
    expect(ctx.db.prepare("SELECT id FROM restores").get()).toBeUndefined()
    const retry = new Recovery(
      async () => {},
      () => false,
    )
    const fresh = await retry.preview(ctx, id)
    expect(fresh.conflicts).toEqual(["문서.md"])
    const draft = fresh.changes.find((c) => c.path === "문서.md")
    expect(draft).toMatchObject({ editorBlocked: true })
    expect(draft?.id).toBeUndefined()
    const safe = fresh.changes.find((c) => c.path === "first")
    expect(await retry.restore(ctx, fresh.previewId, [safe?.id ?? ""])).toEqual({
      applied: ["first"],
      skipped: [],
      conflicts: ["문서.md"],
    })
    expect(readFileSync(join(cwd, "문서.md"), "utf8")).toBe("from AI")
  })
  test("확인 도중의 변경도 선택한 여러 파일 중 첫 파일을 게시하기 전에 차단한다", async () => {
    const { ctx, cwd, start } = setup()
    const { id, write, finish } = await start()
    await write("first", Buffer.from("added"))
    await write("second", Buffer.from("from AI"))
    await finish()
    const recovery = new Recovery(
      async () => {
        writeFileSync(join(cwd, "second"), "외부 수정")
      },
      () => false,
    )
    const view = await recovery.preview(ctx, id)
    const ids = view.changes.map((c) => c.id ?? "")
    await expect(recovery.restore(ctx, view.previewId, ids)).rejects.toThrow("conflict")
    expect(readFileSync(join(cwd, "first"), "utf8")).toBe("added")
    expect(readFileSync(join(cwd, "second"), "utf8")).toBe("외부 수정")
    expect(ctx.db.prepare("SELECT id FROM restores").get()).toBeUndefined()
  })
  test("세대가 바뀌어도 원래 세션과 게시한 변경의 원시 바이트만 조회한다", async () => {
    const { ctx, cwd, start } = setup()
    const path = "원본"
    const before = Buffer.from([0, 255, 13, 10])
    const after = Buffer.from("한글\r\n")
    writeFileSync(join(cwd, path), before)
    const { id, write, finish } = await start()
    const receipt = await write(path, after)
    await finish()
    writeFileSync(join(cwd, path), "later")
    await expect(history({ ...ctx, sessionId: "other" }, id)).rejects.toBeInstanceOf(DesktopError)
    expect(await history(ctx, id)).toEqual({
      sourceId: id,
      checkpointId: id,
      runId: "r",
      undo: false,
      excluded: [],
      indexBefore: { git: false },
      indexAfter: { git: false },
      files: [
        {
          relativePath: path,
          parentIdentity: ctx.root.identity,
          before: expect.objectContaining({ exists: true, sha256: hash("sha256", before) }),
          after: expect.objectContaining({ exists: true, sha256: hash("sha256", after) }),
          steps: [{ id: receipt, before, after, owned: true }],
        },
      ],
    })
  })

  test("중단된 실행의 실제 호출 사이와 양끝의 외부 변경은 귀속하지 않는다", async () => {
    const { ctx, cwd, db, start } = setup()
    const path = join(cwd, "edit")
    writeFileSync(path, "one\nsep1\ntwo\nsep2\nthree\nsep3\nfour\nsep4\nfive")
    const { id, write: save, finish } = await start()
    // 예전 원장에는 외부 편집 뒤에도 같은 실행이 이어진 경우가 있다. 새 AI 쓰기는 이를 거절한다.
    async function write(file: string, after: Buffer) {
      const receipt = await save(file, after, {
        kind: "editor-save",
        draftId: randomUUID(),
        revision: 1,
      })
      if (!receipt) throw new Error("missing write")
      const actor = {
        kind: "ai-write",
        checkpointId: id,
        runId: "r",
        toolCallId: randomUUID(),
        callId: randomUUID(),
        argsHash: hash("sha256", after),
      }
      db.prepare(
        `UPDATE mutations SET kind='ai-write',sessionId='s',checkpointId=?,runId='r',toolCallId=?,intent=? WHERE id=?`,
      ).run(id, actor.toolCallId, JSON.stringify(actor), receipt)
      return receipt
    }
    writeFileSync(path, "외부1\nsep1\ntwo\nsep2\nthree\nsep3\nfour\nsep4\nfive")
    const first = await write(
      "edit",
      Buffer.from("외부1\nsep1\nAI2\nsep2\nthree\nsep3\nfour\nsep4\nfive"),
    )
    writeFileSync(path, "외부1\nsep1\nAI2\nsep2\n외부3\nsep3\nfour\nsep4\nfive")
    const second = await write(
      "edit",
      Buffer.from("외부1\nsep1\nAI2\nsep2\n외부3\nsep3\nAI4\nsep4\nfive"),
    )
    const current = Buffer.from("외부1\nsep1\nAI2\nsep2\n외부3\nsep3\nAI4\nsep4\n외부5")
    writeFileSync(path, current)
    await finish(true)
    db.exec("UPDATE changes SET attribution='ai'; UPDATE mutations SET createdAt=1")
    const [file] = (await history(ctx, id)).files
    if (!file) throw new Error("missing change")
    expect(file.steps.map((s) => (s.owned ? s.id : false))).toEqual([
      false,
      first,
      false,
      second,
      false,
    ])
    const { blocks, file: whole } = compareBlocks(file.steps, current)
    expect(whole).toBe(false)
    const eligible = blocks.filter((b) => b.eligible)
    expect(eligible.map((b) => b.stepId)).toEqual([first, second])
    expect(
      restoreBlocks(
        file.steps,
        current,
        eligible.map((b) => b.id),
      )?.toString(),
    ).toBe("외부1\nsep1\ntwo\nsep2\n외부3\nsep3\nfour\nsep4\n외부5")
    const recovery = new Recovery(
      async (content) => {
        expect(content.destructive).toBe(true)
      },
      () => true,
    )
    const preview = await recovery.preview(ctx, id)
    const selected = preview.changes.flatMap((c) => c.blocks.flatMap((b) => (b.id ? [b.id] : [])))
    expect(preview.conflicts).toEqual(["edit"])
    expect(await recovery.restore(ctx, preview.previewId, selected)).toEqual({
      applied: ["edit"],
      skipped: [],
      conflicts: [],
    })
    expect(readFileSync(path, "utf8")).toBe(
      "외부1\nsep1\ntwo\nsep2\n외부3\nsep3\nfour\nsep4\n외부5",
    )
  })

  test("빈 파일 생성·삭제를 구별하고 원래대로 돌아온 경로는 보호한다", async () => {
    const { ctx, cwd, start } = setup()
    writeFileSync(join(cwd, "old"), "")
    const { id, write, finish } = await start()
    const create = await write("new", Buffer.alloc(0))
    const remove = await write("old", null)
    await write("temporary", Buffer.alloc(0))
    await write("temporary", null)
    await finish()
    const files = (await history(ctx, id)).files
    const steps = (path: string) => files.find((f) => f.relativePath === path)?.steps
    expect(steps("new")).toEqual([
      { id: create, before: null, after: Buffer.alloc(0), owned: true },
    ])
    expect(steps("old")).toEqual([
      { id: remove, before: Buffer.alloc(0), after: null, owned: true },
    ])
    expect(steps("temporary")?.some((s) => s.owned)).toBe(false)
  })

  testMutation(
    "AI 삭제 뒤 별도로 생성한 규칙은 복원 이력에 남지만 대화에 귀속되지 않는다",
    undefined,
    async (_, defer) => {
      const { ctx, cwd, db, start } = setup(defer)
      const document = "AGENTS.md"
      const path = join(cwd, document)
      const before = Buffer.from("기존 규칙\n")
      writeFileSync(path, before)
      const { id, write, finish } = await start()
      const removal = await write(document, null)
      await finish()

      const rules = new RulePreview(
        () => ({ ...ctx, sessionId: null }),
        () => "ko",
      )
      const { reviewId } = await rules.inspect(ctx)
      const request = { projectId: ctx.projectId, workspaceId: ctx.workspaceId, reviewId }
      const { planId } = await rules.compare({ ...request, keys: ["tdd"] })
      const result = await rules.create(
        { ...request, planId, document },
        async () => {},
        () => {},
      )
      expect(result.status).toBe("applied")
      const creation = db.prepare("SELECT id FROM mutations WHERE sessionId IS NULL").get()?.id
      const after = readFileSync(path)
      const [file] = (await history(ctx, id)).files
      expect(file?.steps).toEqual([
        { id: removal, before, after: null, owned: true },
        { id: creation, before: null, after, owned: false },
      ])
      for (const patch of [
        "intent=json_set(intent,'$.sha256',indexRef)",
        "intent=json_set(intent,'$.kind','editor-save')",
        "intent=json_remove(intent,'$.reviewId')",
        "preRef=(SELECT preRef FROM mutations WHERE kind='ai-write')",
      ]) {
        db.exec(`SAVEPOINT damage; UPDATE mutations SET ${patch} WHERE sessionId IS NULL`)
        await expect(history(ctx, id), patch).rejects.toBeInstanceOf(DesktopError)
        db.exec("ROLLBACK TO damage; RELEASE damage")
      }
    },
  )

  testMutation(
    "다른 편집이 같은 내용으로 돌아와도 작업 소유권을 복구하지 않는다",
    10_000,
    async (_, defer) => {
      const { ctx, cwd, start } = setup(defer)
      writeFileSync(join(cwd, "shared"), "base")
      const { id, write, finish } = await start()
      const ai = await write("shared", Buffer.from("same"))
      const user = { kind: "editor-save" as const, draftId: "edit", revision: 1 }
      const edit = await write("shared", Buffer.from("different"), user)
      const revert = await write("shared", Buffer.from("same"), { ...user, revision: 2 })
      await finish()
      const shared = (await history(ctx, id)).files.find(
        (file) => file.relativePath === "shared",
      )?.steps
      if (!shared) throw new Error("missing change")
      expect(shared.map((s) => [s.id, s.owned])).toEqual([
        [ai, true],
        [edit, false],
        [revert, false],
      ])
      const result = compareBlocks(shared, Buffer.from("same"))
      expect(result.file || result.blocks.some((b) => b.eligible)).toBe(false)
    },
  )

  testMutation(
    "복원 취소는 적용된 복원의 실제 직전본에 묶이고 미완료·변조·재사용은 거절한다",
    10_000,
    async (_, defer) => {
      const { ctx, cwd, db, start } = setup(defer)
      const path = join(cwd, "edit")
      writeFileSync(path, "old\nbase")
      const { id, write, finish } = await start()
      await write("edit", Buffer.from("AI\nbase"))
      await finish()
      const before = Buffer.from("AI\nuser")
      const after = Buffer.from("old\nuser")
      writeFileSync(path, before)
      const restoreId = randomUUID()
      const receipt = await write("edit", after, {
        kind: "restore",
        checkpointId: id,
        sourceId: id,
        restoreId,
        changeIds: [randomUUID()],
      })
      ctx.generation = randomUUID()
      const result = await history(ctx, restoreId)
      expect(result).toMatchObject({
        checkpointId: id,
        sourceId: restoreId,
        runId: "r",
        undo: true,
      })
      expect(result.files[0]?.steps).toEqual([{ id: receipt, owned: true, before, after }])
      expect(restoreBlocks(result.files[0]?.steps ?? [], after, ["file"])).toEqual(before)
      for (const patch of [
        "UPDATE restores SET state='pending'",
        "UPDATE restoreItems SET state='pending'",
        "UPDATE restoreItems SET expectedHash=preHash",
        "UPDATE restoreItems SET preRef=expectedHash",
        "UPDATE mutations SET stagedIdentity=parentIdentity WHERE kind='restore'",
        "UPDATE mutations SET ordinal=2 WHERE kind='restore'",
        "UPDATE mutations SET sourceId=restoreId WHERE kind='restore'",
        "DELETE FROM restoreItems",
        "DELETE FROM mutations WHERE kind='restore'",
      ]) {
        db.exec(`SAVEPOINT damage; ${patch}`)
        await expect(history(ctx, restoreId), patch).rejects.toBeInstanceOf(DesktopError)
        db.exec("ROLLBACK TO damage; RELEASE damage")
      }
      const undoId = randomUUID()
      await write("edit", before, {
        kind: "restore-undo",
        checkpointId: id,
        sourceId: restoreId,
        restoreId: undoId,
        changeIds: [randomUUID()],
      })
      await expect(history(ctx, restoreId)).rejects.toBeInstanceOf(DesktopError)
      await expect(history(ctx, undoId)).rejects.toBeInstanceOf(DesktopError)
    },
  )

  test("관찰 정체·원본·도구·경로·세대 등 원장 근거가 일치하지 않으면 복원을 열지 않는다", async () => {
    const { ctx, cwd, db, start } = setup()
    writeFileSync(join(cwd, "file"), "base")
    const { id, write, finish } = await start()
    await write("file", Buffer.from("published"))
    await expect(history(ctx, id)).rejects.toBeInstanceOf(DesktopError)
    await finish()
    const actual = await ctx.objects.capture(ctx.root, "file")
    if (!actual.exists) throw new Error("missing publication")
    const differentId = `${actual.identity.split(":")[0]}:123`
    const forged = await saveRef(ctx, { ...actual, identity: differentId })
    const forgedBefore = await saveRef(ctx, {
      ...actual,
      identity: differentId,
      sha256: hash("sha256", "base"),
      size: 4,
    })
    for (const patch of [
      `UPDATE mutations SET stagedIdentity='${differentId}', observedRef='${forged}'`,
      `UPDATE changes SET afterRef='${forged}'`,
      `UPDATE mutations SET preRef='${forgedBefore}'`,
      `INSERT INTO checkpoints SELECT '${randomUUID()}',runId,state,createdAt,sourceRef FROM checkpoints`,
      "UPDATE mutations SET parentIdentity='1:2'",
      "UPDATE mutations SET generation='another'",
      "UPDATE mutations SET state='pending'",
      "UPDATE mutations SET state='cancelled'",
      "UPDATE mutations SET toolCallId='another'",
      "UPDATE mutations SET observedRef=preRef",
      "UPDATE mutations SET expectedRef=observedRef",
      "UPDATE mutations SET indexRef='invalid'",
      "UPDATE changes SET relativePath='../file'",
      "UPDATE changes SET beforeRef=afterRef",
      "UPDATE changes SET indexAfter=afterRef",
      "DELETE FROM changes",
    ]) {
      db.exec(`SAVEPOINT damage; ${patch}`)
      await expect(history(ctx, id), patch).rejects.toBeInstanceOf(DesktopError)
      db.exec("ROLLBACK TO damage; RELEASE damage")
    }
  })

  test("Git 단계 원본을 양쪽 모두 검증하고 외부 변경만 있는 경로는 선택하지 않는다", async () => {
    const { ctx, cwd, db, start } = setup()
    const command = gitCommand(cwd)
    const git = (...args: string[]) =>
      execFileSync(command.executable, [...command.args, ...args], command.options)
    git("init", "-q")
    ctx.repository = ctx.root
    writeFileSync(join(cwd, "file"), "old stage")
    git("add", "file")
    const { id, finish } = await start()
    writeFileSync(join(cwd, "file"), "new stage")
    git("add", "file")
    writeFileSync(join(cwd, "file"), "user")
    await finish()
    db.exec("UPDATE changes SET attribution='ai'; PRAGMA query_only=ON")
    const { indexBefore, indexAfter, files } = await history(ctx, id)
    expect(indexBefore).not.toEqual(indexAfter)
    expect(files[0]?.steps).toEqual([
      {
        id: expect.any(String),
        owned: false,
        before: Buffer.from("old stage"),
        after: Buffer.from("user"),
      },
    ])
    writeFileSync(join(ctx.objects.directory, hash("sha256", "new stage")), "damaged")
    await expect(history(ctx, id)).rejects.toBeInstanceOf(DesktopError)
  })
})
