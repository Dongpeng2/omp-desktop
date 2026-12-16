import { hash, randomUUID } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { beforeAll, describe, expect, onTestFailed, onTestFinished, test } from "vitest"
import { failurePhases } from "../../../tests/fixtures/failure-phases"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { history } from "./history"
import { acknowledge } from "./interrupted"
import { recoveryList } from "./list"
import {
  afterMutations,
  type Defer,
  objectHelper as helper,
  mutationWork,
  testMutation,
  windowsCI,
} from "./object-helper.fixture"
import { Objects } from "./objects"
import type { Context, OwnerContext, Write } from "./records"
import { checkpoint, finishCheckpoint } from "./snapshot"
import { publish } from "./writer"

let suite: string

function setup(defer: Defer = onTestFinished, time?: ReturnType<typeof failurePhases>) {
  const base = mkdtempSync(join(suite, "case-"))
  const work = join(base, "작업")
  const data = join(base, "data")
  mkdirSync(work)
  mkdirSync(data)
  const root = inspectRoot(work)
  const db = openDatabase(data)
  defer(() => db.close())
  db.prepare(`INSERT INTO projects(id,rootKey,displayPath,name,trustedIdentity,sortOrder)
    VALUES('p',?,?,'작업',?,0)`).run(root.rootKey, work, root.identity)
  db.prepare(`INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity)
    VALUES('w','p','local',?,?,?)`).run(root.rootKey, work, root.identity)
  db.exec(`INSERT INTO sessions VALUES('s','w'),('other','w');
    INSERT INTO sessionIndex(sessionId,storeKey,ompSessionId,title,pinned,sortOrder,lastOpenedAt)
      SELECT id,'store',id,'test',0,0,1 FROM sessions`)
  const ctx: Context = {
    db,
    root,
    repository: undefined,
    objects: new Objects(data, helper),
    helper,
    projectId: "p",
    workspaceId: "w",
    sessionId: "s",
    generation: randomUUID(),
    assertAccess() {
      if (!db.isOpen) throw new Error("closed")
    },
  }
  async function start(owner = ctx) {
    time?.next("checkpoint")
    const run = randomUUID()
    db.prepare("INSERT INTO runs(id,sessionId,state,startedAt) VALUES(?,?,'running',1)").run(
      run,
      owner.sessionId,
    )
    const { id } = await checkpoint(owner, run)
    async function finish(at: number, interrupted = false) {
      time?.next("finish-checkpoint")
      db.prepare("UPDATE runs SET state=?,endedAt=? WHERE id=?").run(
        interrupted ? "interrupted" : "completed",
        at,
        run,
      )
      await finishCheckpoint(owner, id, interrupted)
      db.prepare("UPDATE checkpoints SET createdAt=? WHERE id=?").run(at, id)
      return id
    }
    return { id, run, finish }
  }
  async function write(
    relativePath: string,
    after: Buffer | null,
    actor: Write["actor"],
    owner: OwnerContext = ctx,
  ) {
    const [id] = await publish(owner, [
      {
        actor,
        relativePath,
        parentIdentity: inspectRoot(dirname(join(work, relativePath))).identity,
        before: await owner.objects.capture(root, relativePath),
        after,
        index: { git: false },
      },
    ])
    if (!id) throw new Error("missing receipt")
    return id
  }
  return { ctx, db, work, start, write }
}

describe.runIf(process.platform === "win32" && process.arch === "x64")("R10 · 복구 목록", () => {
  beforeAll(() => {
    suite = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-list-")))
  })
  afterMutations(() => rmSync(suite, { recursive: true, force: true }))

  test("같은 폴더의 다른 세션과 준비 중 지점은 제외하고 중단·빈 작업도 세대가 바뀌어도 남긴다", {
    timeout: windowsCI ? 50_000 : undefined,
  }, ({ signal }) => {
    const time = failurePhases("prepare", signal)
    onTestFailed(time.report)
    const expired = windowsCI ? Promise.withResolvers<never>() : undefined
    async function within<T>(ms: number, name: string, run: () => Promise<T>) {
      if (!expired) return run()
      const deadline = performance.now() + ms
      const timer = AbortSignal.timeout(ms)
      const fail = () => {
        time.finish()
        expired.reject(new Error(name))
      }
      timer.addEventListener("abort", fail, { once: true })
      try {
        const value = await run()
        if (timer.aborted || performance.now() >= deadline) throw new Error(name)
        return value
      } finally {
        timer.removeEventListener("abort", fail)
      }
    }
    const work = mutationWork(async (defer) => {
      try {
        const { ctx, db, latest, first } = await within(30_000, "지점 준비 기한 초과", async () => {
          const { ctx, db, work, start } = setup(defer, time)
          const first = await (await start()).finish(1)
          const changed = await start()
          writeFileSync(join(work, "추가"), "")
          const second = await changed.finish(3, true)
          const third = await (await start()).finish(3)
          await (await start({ ...ctx, sessionId: "other" })).finish(4)
          await start()
          const latest = [
            { id: second, kind: "checkpoint", createdAt: 3, interrupted: true, files: 1 },
            { id: third, kind: "checkpoint", createdAt: 3, interrupted: false, files: 0 },
          ].sort((a, b) => a.id.localeCompare(b.id))
          return { ctx, db, latest, first }
        })
        time.next("lookup")
        await within(20_000, "목록 확인 기한 초과", async () => {
          ctx.generation = randomUUID()
          db.exec("PRAGMA query_only=ON")
          expect((await recoveryList(ctx)).view).toEqual({
            items: [
              ...latest,
              { id: first, kind: "checkpoint", createdAt: 1, interrupted: false, files: 0 },
            ],
            interruptions: [],
          })
        })
      } finally {
        time.finish()
      }
    })
    return expired ? Promise.race([work, expired.promise]) : work
  })

  test("명세를 읽는 동안 바뀐 세대나 실행 소유권을 이전 목록과 섞지 않는다", async () => {
    const { ctx, db, start } = setup()
    await (await start()).finish(1)
    const switched = recoveryList(ctx)
    ctx.generation = randomUUID()
    await expect(switched).rejects.toMatchObject({ code: "stale" })
    const moved = recoveryList(ctx)
    db.exec("UPDATE runs SET sessionId='other'")
    await expect(moved).rejects.toMatchObject({ code: "stale" })
  })

  testMutation(
    "실행당 복구 지점이 중복되거나 복원 ID와 겹치면 불가능한 비교를 제시하지 않는다",
    undefined,
    async (signal, defer) => {
      const time = failurePhases("prepare", signal)
      onTestFailed(time.report)
      try {
        const { ctx, db, start } = setup(defer, time)
        const first = await start()
        const ambiguous = await first.finish(1)
        const second = await start()
        const accessible = await second.finish(2)
        for (const change of [
          `INSERT INTO checkpoints SELECT '${randomUUID()}',runId,state,createdAt,sourceRef FROM checkpoints WHERE id='${ambiguous}'`,
          `INSERT INTO restores VALUES('${ambiguous}','${accessible}','completed')`,
        ]) {
          time.next("collision")
          db.exec(`SAVEPOINT collision; ${change}`)
          time.next("lookup")
          expect((await recoveryList(ctx)).view.items).toMatchObject([{ id: accessible }])
          time.next("rollback")
          db.exec("ROLLBACK TO collision; RELEASE collision")
        }
      } finally {
        time.finish()
      }
    },
  )

  testMutation(
    "다른 세션의 실행을 옮겨도 원본 소유자가 다르면 목록을 반환하지 않는다",
    undefined,
    async (signal, defer) => {
      const time = failurePhases("prepare", signal)
      onTestFailed(time.report)
      try {
        const { ctx, db, start } = setup(defer, time)
        const point = await start({ ...ctx, sessionId: "other" })
        await point.finish(2)
        time.next("change-owner")
        db.exec("UPDATE runs SET sessionId='s'")
        time.next("lookup")
        await expect(recoveryList(ctx)).rejects.toMatchObject({ code: "conflict" })
      } finally {
        time.finish()
      }
    },
  )

  test("폐기·삭제·권한 철회 뒤에는 남은 자료를 노출하지 않고 세션을 복구하면 다시 조회한다", async () => {
    const { ctx, db, start } = setup()
    const id = await (await start()).finish(1)
    for (const change of [
      "UPDATE sessionIndex SET deletedAt=2 WHERE sessionId='s'",
      "DELETE FROM sessionIndex WHERE sessionId='s'",
      "UPDATE workspaces SET retiredAt=2",
      "UPDATE projects SET trustedIdentity=NULL",
    ]) {
      db.exec(`SAVEPOINT retire; ${change}`)
      await expect(recoveryList(ctx), change).rejects.toBeInstanceOf(DesktopError)
      db.exec("ROLLBACK TO retire; RELEASE retire")
    }
    expect((await recoveryList(ctx)).view.items).toMatchObject([{ id }])
  })

  test("적용한 복원만 한 번 취소할 수 있고 취소가 끝나도 원래 체크포인트를 유지한다", async () => {
    const { ctx, db, work, start, write } = setup()
    const path = "대상"
    writeFileSync(join(work, path), "original")
    const point = await start()
    writeFileSync(join(work, path), "changed")
    const checkpointId = await point.finish(1, true)
    const restoreId = randomUUID()
    await write(path, Buffer.from("original"), {
      kind: "restore",
      checkpointId,
      sourceId: checkpointId,
      restoreId,
      changeIds: [randomUUID()],
    })
    db.exec("UPDATE mutations SET createdAt=17")
    ctx.generation = randomUUID()
    const checkpoint = {
      id: checkpointId,
      kind: "checkpoint",
      createdAt: 1,
      interrupted: true,
      files: 1,
    }
    const { items } = (await recoveryList(ctx)).view
    expect(items).toEqual([
      { id: restoreId, kind: "undo", createdAt: 17, interrupted: false, files: 1 },
      checkpoint,
    ])
    expect((await recoveryList({ ...ctx, sessionId: "other" })).view.items).toEqual([])
    const sourceId = items[0]?.id
    if (!sourceId) throw new Error("missing undo")
    expect(await history(ctx, sourceId)).toMatchObject({
      sourceId: restoreId,
      checkpointId,
      undo: true,
    })
    await write(path, Buffer.from("changed"), {
      kind: "restore-undo",
      checkpointId,
      sourceId,
      restoreId: randomUUID(),
      changeIds: [randomUUID()],
    })
    expect((await recoveryList(ctx)).view.items).toEqual([checkpoint])
    expect(readFileSync(join(work, path), "utf8")).toBe("changed")
  })

  test("다른 작업의 경로는 세션에 노출하지 않고 옮겨진 상위 폴더만 잠근다", async () => {
    const { ctx, work, db, write } = setup()
    const w = { ...ctx, sessionId: null }
    mkdirSync(join(work, "folder"))
    const ids: string[] = []
    for (const file of ["folder/note.txt", "other"]) {
      writeFileSync(join(work, file), "old")
      ids.push(
        await write(
          file,
          Buffer.from("new"),
          { kind: "editor-save", draftId: randomUUID(), revision: 1 },
          w,
        ),
      )
    }
    db.exec("UPDATE mutations SET state='published',observedRef=NULL")
    renameSync(join(work, "folder"), join(work, "elsewhere"))
    const session = await recoveryList(ctx)
    expect(session.view.interruptions).toEqual([])
    expect(session.view.workspaceBlocked).toBe(true)
    expect(session.pending.size).toBe(0)
    const all = await recoveryList(w)
    expect(all.view.interruptions).toContainEqual({
      id: ids[0],
      path: "folder/note.txt",
      state: "unavailable",
    })
    expect([...all.pending.keys()]).toEqual([ids[1]])
    const available = all.pending.get(ids[1] ?? "")
    if (!available) throw Error("missing receipt")
    await acknowledge(w, available)
    expect(readFileSync(join(work, "elsewhere/note.txt"), "utf8")).toBe("new")
    expect((await recoveryList(w)).view.interruptions).toEqual([
      { id: ids[0], path: "folder/note.txt", state: "unavailable" },
    ])
    renameSync(join(work, "elsewhere"), join(work, "folder"))
    expect((await recoveryList(w)).view.interruptions).toMatchObject([
      { id: ids[0], state: "after" },
    ])
  })

  testMutation(
    "중단 원장은 실제 파일·잔여물과 대조하고 마지막 관찰을 확인 전까지 보존한다",
    15_000,
    async (_, defer) => {
      const { ctx, db, work, write, start } = setup(defer)
      async function change(path: string, bytes: Buffer, scope = ctx) {
        const point = await start(scope)
        const receipt = await write(
          path,
          bytes,
          {
            kind: "ai-write",
            checkpointId: point.id,
            runId: point.run,
            toolCallId: randomUUID(),
            callId: randomUUID(),
            argsHash: hash("sha256", bytes),
          },
          scope,
        )
        await point.finish(1, true)
        return receipt
      }
      const privateId = await change("비공개", Buffer.from("private"), {
        ...ctx,
        sessionId: "other",
      })
      const created = await change("빈 파일", Buffer.alloc(0))
      writeFileSync(join(work, "수정"), "old")
      const edited = await change("수정", Buffer.from("next"))
      writeFileSync(join(work, "직접 편집"), "draft")
      const editorId = await write(
        "직접 편집",
        Buffer.from("saved"),
        { kind: "editor-save", draftId: randomUUID(), revision: 1 },
        { ...ctx, sessionId: null },
      )
      // 실제 게시 뒤 완료 기록만 남기기 전 시점. 한 대상은 외부 편집과 미확인 잔여물이 있다.
      db.exec(`UPDATE mutations SET state='published', observedRef=NULL,
      createdAt=CASE WHEN relativePath='수정' THEN 2 ELSE 1 END`)
      const residue = join(work, `.omp-desktop-${edited}.held`)
      writeFileSync(residue, "unowned")
      writeFileSync(join(work, "수정"), "other")
      ctx.generation = randomUUID()
      db.exec("PRAGMA query_only=ON")
      const { view, pending } = await recoveryList(ctx)
      const revision = (value: string) => ({
        sha256: hash("sha256", value),
        size: Buffer.byteLength(value),
      })
      expect(view.interruptions).toEqual([
        {
          id: edited,
          path: "수정",
          state: "conflict",
          before: revision("old"),
          expected: revision("next"),
          current: revision("other"),
          unknownResidue: true,
        },
        {
          id: created,
          path: "빈 파일",
          state: "after",
          before: null,
          expected: revision(""),
          current: revision(""),
          unknownResidue: false,
        },
      ])
      expect([...pending.keys()]).toEqual([edited, created])
      expect(readFileSync(residue, "utf8")).toBe("unowned")
      const observation = pending.get(created)
      if (!observation) throw new Error("missing evidence")
      db.exec("PRAGMA query_only=OFF")
      await acknowledge(ctx, observation)
      expect((await recoveryList(ctx)).view.interruptions).toEqual([view.interruptions[0]])
      db.exec(`UPDATE sessionIndex SET archivedAt=3 WHERE sessionId='other';
       UPDATE sessionIndex SET deletedAt=4 WHERE sessionId='s';
       UPDATE workspaces SET retiredAt=5 WHERE id='w';
       INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity)
         SELECT 'new',projectId,kind,rootKey,displayPath,identity FROM workspaces WHERE id='w';`)
      const workspace = { ...ctx, sessionId: null, workspaceId: "new", generation: randomUUID() }
      const all = await recoveryList(workspace)
      expect(all.view.items).toEqual([])
      expect(new Set(all.pending.keys())).toEqual(new Set([edited, privateId, editorId]))
      const interrupted = all.pending.get(editorId)
      if (!interrupted) throw Error("missing editor receipt")
      db.exec("UPDATE projects SET trustedIdentity=NULL")
      await expect(acknowledge(workspace, interrupted)).rejects.toThrow("denied")
      db.prepare("UPDATE projects SET trustedIdentity=?").run(ctx.root.identity)
      const fresh = (await recoveryList(workspace)).pending.get(editorId)
      if (!fresh) throw Error("missing evidence")
      await acknowledge(workspace, fresh)
      expect(readFileSync(join(work, "직접 편집"), "utf8")).toBe("saved")
      expect(
        (await recoveryList(workspace)).view.interruptions.map((row) => row.id).sort(),
      ).toEqual([edited, privateId].sort())
    },
  )
})
