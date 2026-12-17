import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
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
import { beforeAll, describe, expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { captureIndex } from "./git-index"
import { acknowledge, inspectInterruption, reattach } from "./interrupted"
import { recoveryList } from "./list"
import { mutate, type Phase } from "./mutation"
import {
  afterMutations,
  type Defer,
  objectHelper as helper,
  testMutation,
} from "./object-helper.fixture"
import { Objects } from "./objects"
import { type Context, readRef, saveRef } from "./records"
import { checkpoint, finishCheckpoint } from "./snapshot"
import { fileRef } from "./types"

const original = Buffer.from("원본\r\n")
const changed = Buffer.from([0, 13, 10, 255])
const rules = Buffer.from("## TDD\n먼저 시험을 작성한다.\n")
const relativePath = "하위/한글-e\u0301.txt"
let base: string

function setup(target: string, defer: Defer) {
  const directory = mkdtempSync(join(base, "격리-"))
  const data = join(directory, "private")
  const work = join(directory, "작업")
  const path = join(work, target)
  const parent = dirname(path)
  mkdirSync(parent, { recursive: true })
  mkdirSync(data)
  const root = inspectRoot(work)
  const db = openDatabase(data)
  defer(() => db.close())
  db.prepare(`INSERT INTO projects(id,rootKey,displayPath,name,trustedIdentity,sortOrder)
    VALUES('p',?,?,'작업',?,0)`).run(root.rootKey, work, root.identity)
  db.prepare(`INSERT INTO workspaces VALUES('w','p','local',?,?,NULL,?,NULL)`).run(
    root.rootKey,
    work,
    root.identity,
  )
  db.exec("INSERT INTO sessions VALUES('s','w')")
  const ctx: Context = {
    db,
    root,
    helper,
    repository: undefined,
    objects: new Objects(data, helper),
    sessionId: "s",
    workspaceId: "w",
    projectId: "p",
    generation: "reopened",
    assertAccess() {
      if (!db.isOpen) throw new DesktopError("stale")
    },
  }
  return { ctx, parent, path }
}

function git(cwd: string, ...args: string[]) {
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
}

async function interrupt(
  stop: Phase | "done" | "pending" | "before-go",
  operation: "replace" | "create" | "delete" | "restore" | "git" | "ai" | "rule-create" = "replace",
  defer: Defer = onTestFinished,
) {
  const rule = operation === "rule-create"
  const target = rule ? "AGENTS.md" : relativePath
  const { ctx, parent, path } = setup(target, defer)
  const { db, objects, root } = ctx
  const id = randomUUID()
  const parentIdentity = inspectRoot(parent).identity
  const stagedName = `.omp-desktop-${id}.stage`
  const detachedName = `.omp-desktop-${id}.held`
  const restoreId = randomUUID()
  const remaining = "하위/남음.txt"
  if (operation === "restore") {
    db.exec("INSERT INTO runs VALUES('run','s','running',1,NULL,NULL)")
    writeFileSync(path, changed)
    writeFileSync(join(root.displayPath, remaining), changed)
    const point = await checkpoint(ctx, "run")
    writeFileSync(path, original)
    rmSync(join(root.displayPath, remaining))
    await finishCheckpoint(ctx, point.id, false)
    db.exec("UPDATE runs SET state='completed',endedAt=2")
    db.prepare("INSERT INTO restores VALUES(?,?,'pending')").run(restoreId, point.id)
  }
  if (!rule && operation !== "create" && operation !== "restore") writeFileSync(path, original)
  if (operation === "git") {
    ctx.repository = root
    git(root.displayPath, "init", "-q")
    git(root.displayPath, "add", "--", relativePath)
  }
  if (operation === "ai") {
    db.exec("INSERT INTO runs VALUES('run','s','running',1,NULL,NULL)")
    await checkpoint({ ...ctx, generation: "previous" }, "run")
  }
  const before = await objects.capture(root, target)
  const bytes = rule ? rules : operation === "create" ? Buffer.alloc(0) : changed
  const next = operation === "delete" ? null : { bytes, sha256: await objects.put(bytes) }
  db.prepare(`INSERT INTO mutations(id,sessionId,workspaceId,kind,generation,ordinal,relativePath,rootIdentity,
      parentIdentity,indexRef,preRef,expectedRef,intent,stagedName,detachedName,state,createdAt)
    VALUES(?,NULL,'w','editor-save','previous',0,?,?,?,?,?,?,?,?,?,'pending',1)`).run(
    id,
    target,
    root.identity,
    parentIdentity,
    await saveRef(ctx, await captureIndex(root, ctx.repository, objects)),
    await saveRef(ctx, before),
    await saveRef(
      ctx,
      next ? { exists: true, sha256: next.sha256, size: bytes.length } : { exists: false },
    ),
    JSON.stringify(
      rule
        ? {
            kind: "rule-create",
            reviewId: randomUUID(),
            planId: randomUUID(),
            sha256: next?.sha256,
          }
        : { kind: "editor-save", draftId: "draft", revision: 1 },
    ),
    stagedName,
    detachedName,
  )
  const other = randomUUID()
  if (operation === "ai" && next) {
    const checkpointId = db.prepare("SELECT id FROM checkpoints WHERE runId='run'").get()?.id
    if (typeof checkpointId !== "string") throw new Error("missing checkpoint")
    const intent = {
      kind: "ai-write",
      checkpointId,
      runId: "run",
      toolCallId: "tool",
      callId: "call",
      argsHash: next.sha256,
    }
    db.prepare(
      "UPDATE mutations SET sessionId='s',kind='ai-write',checkpointId=?,runId='run',toolCallId='tool',intent=? WHERE id=?",
    ).run(checkpointId, JSON.stringify(intent), id)
  }
  if (operation === "restore" && before.exists && next) {
    const checkpointId = String(
      db.prepare("SELECT checkpointId FROM restores WHERE id=?").get(restoreId)?.checkpointId,
    )
    const intent = () =>
      JSON.stringify({
        kind: "restore",
        restoreId,
        checkpointId,
        sourceId: checkpointId,
        changeIds: [randomUUID()],
      })
    db.prepare(
      "UPDATE mutations SET sessionId='s',kind='restore',checkpointId=?,sourceId=?,restoreId=?,intent=? WHERE id=?",
    ).run(checkpointId, checkpointId, restoreId, intent(), id)
    db.prepare(`INSERT INTO mutations(id,sessionId,workspaceId,kind,checkpointId,sourceId,restoreId,generation,ordinal,
        relativePath,rootIdentity,parentIdentity,indexRef,preRef,expectedRef,intent,stagedName,detachedName,state,createdAt)
      SELECT ?,sessionId,workspaceId,kind,checkpointId,sourceId,restoreId,generation,1,?,rootIdentity,parentIdentity,
        indexRef,?,expectedRef,?,?,?,state,createdAt FROM mutations WHERE id=?`).run(
      other,
      remaining,
      await saveRef(ctx, { exists: false }),
      intent(),
      `.omp-desktop-${other}.stage`,
      `.omp-desktop-${other}.held`,
      id,
    )
    db.prepare(`INSERT INTO restoreItems SELECT restoreId,relativePath,preRef,CASE ordinal WHEN 0 THEN ? ELSE 'absent' END,
        ?,'pending' FROM mutations WHERE restoreId=?`).run(before.sha256, next.sha256, restoreId)
  }
  if (stop !== "pending") {
    const writing = mutate(
      helper,
      {
        kind: "write",
        id,
        root: root.displayPath,
        rootIdentity: root.identity,
        parentIdentity,
        relativePath: target,
        previous: before.exists ? before : null,
        next,
      },
      async (phase, identity) => {
        if (phase === stop) throw new DesktopError("stale")
        db.prepare(
          "UPDATE mutations SET state=?, stagedIdentity=coalesce(?,stagedIdentity) WHERE id=?",
        ).run(phase, identity ?? null, id)
        if (phase === "detached" && stop === "before-go") throw new DesktopError("stale")
      },
    )
    if (stop === "done") await writing
    else await expect(writing).rejects.toThrow("stale")
  }
  return {
    ctx: operation === "restore" || operation === "ai" ? ctx : { ...ctx, sessionId: null },
    id,
    path,
    stage: join(parent, stagedName),
    held: join(parent, detachedName),
    restoreId,
    other,
    remaining,
  }
}

describe.runIf(process.platform === "win32" && process.arch === "x64")(
  "R10-AC4 · 중단된 쓰기",
  () => {
    beforeAll(() => {
      base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-gap-")))
    })
    afterMutations(() => rmSync(base, { recursive: true, force: true }))

    test.each(["replace", "delete", "restore"] as const)(
      "분리한 %s 원본은 확인한 동일 파일만 복귀하고 나머지 처리는 남긴다",
      async (operation) => {
        const { ctx, id, path, stage, held, other } = await interrupt("before-go", operation)
        const observation = await inspectInterruption(ctx, id)
        expect(observation).toMatchObject({ state: "detached", held: "owned" })
        const owner = inspectRoot(ctx.root.displayPath).identity
        await reattach(ctx, observation)
        expect(readFileSync(path)).toEqual(original)
        expect(await ctx.objects.capture(ctx.root, observation.relativePath)).toEqual(
          observation.before,
        )
        expect(inspectRoot(ctx.root.displayPath).identity).toBe(owner)
        expect(existsSync(held) || existsSync(stage)).toBe(false)
        expect(ctx.db.prepare("SELECT state FROM mutations WHERE id=?").get(id)?.state).toBe(
          "cancelled",
        )
        if (operation === "restore")
          expect(ctx.db.prepare("SELECT state FROM mutations WHERE id=?").get(other)?.state).toBe(
            "pending",
          )
        await expect(reattach(ctx, observation)).rejects.toThrow("stale")
      },
    )

    test("복귀 승인 중 같은 위치를 다른 파일이 선점하면 원본·외부 파일·후보를 보존한다", async () => {
      const { ctx, id, path, stage, held } = await interrupt("detached")
      const observation = await inspectInterruption(ctx, id)
      writeFileSync(path, "외부 작업", { flag: "wx" })
      await expect(reattach(ctx, observation)).rejects.toThrow("stale")
      expect(readFileSync(path, "utf8")).toBe("외부 작업")
      expect(readFileSync(held)).toEqual(original)
      expect(readFileSync(stage)).toEqual(changed)
      expect(await inspectInterruption(ctx, id)).toMatchObject({ state: "conflict" })
    })
    test("분리 응답을 기록하기 전 중단된 공백을 분리본과 준비본으로 구분하고 둘 다 보존한다", async () => {
      const { ctx, id, path, stage, held } = await interrupt("detached")
      const observation = await inspectInterruption(ctx, id)
      expect(observation).toMatchObject({
        state: "detached",
        stage: "owned",
        held: "owned",
        current: { exists: false },
      })
      await expect(acknowledge(ctx, observation)).rejects.toThrow("conflict")
      expect(existsSync(path)).toBe(false)
      expect(readFileSync(held)).toEqual(original)
      expect(readFileSync(stage)).toEqual(changed)
    })

    test("게시 응답이 끊겨도 준비한 ID가 맞으면 승인 후 분리본만 정리하고 실제 결과를 보존한다", async () => {
      const { ctx, id, path, held } = await interrupt("published")
      const observation = await inspectInterruption(ctx, id)
      expect(observation).toMatchObject({ state: "after", stage: "none", held: "owned" })
      expect(readFileSync(held)).toEqual(original)
      await acknowledge(ctx, observation)
      expect(readFileSync(path)).toEqual(changed)
      expect(existsSync(held)).toBe(false)
      const row = ctx.db
        .prepare("SELECT state,observedRef,preRef FROM mutations WHERE id=?")
        .get(id)
      expect(row?.state).toBe("completed")
      expect(await readRef(ctx, String(row?.observedRef), fileRef)).toEqual(
        await ctx.objects.capture(ctx.root, relativePath),
      )
      const before = await readRef(ctx, String(row?.preRef), fileRef)
      expect(before.exists && (await ctx.objects.get(before.sha256))).toEqual(original)
      await expect(acknowledge(ctx, observation)).rejects.toThrow("stale")
    })

    test("준비 후 중단된 저장에서 확인한 준비본만 지우고 원본을 남긴다", async () => {
      const { ctx, id, path, stage } = await interrupt("prepared")
      const observation = await inspectInterruption(ctx, id)
      expect(observation).toMatchObject({ state: "before", stage: "owned", held: "none" })
      expect(readFileSync(stage)).toEqual(changed)
      await acknowledge(ctx, observation)
      expect(existsSync(stage)).toBe(false)
      expect(readFileSync(path)).toEqual(original)
      expect(ctx.db.prepare("SELECT state FROM mutations WHERE id=?").get(id)?.state).toBe(
        "cancelled",
      )
    })

    test("게시 확인된 삭제만 적용으로 보고 분리 중단과 외부 삭제는 완료로 인정하지 않는다", async () => {
      const external = await interrupt("pending", "delete")
      renameSync(external.path, `${external.path}.outside`)
      const unknown = await inspectInterruption(external.ctx, external.id)
      expect(unknown.state).toBe("conflict")
      await expect(acknowledge(external.ctx, unknown)).rejects.toThrow("conflict")
      expect(readFileSync(`${external.path}.outside`)).toEqual(original)

      const gap = await interrupt("published", "delete")
      const detached = await inspectInterruption(gap.ctx, gap.id)
      expect(detached).toMatchObject({ state: "detached", held: "owned", stage: "none" })
      expect(readFileSync(gap.held)).toEqual(original)

      const { ctx, id, path } = await interrupt("done", "delete")
      const result = await inspectInterruption(ctx, id)
      expect(result).toMatchObject({ state: "after", current: { exists: false } })
      await acknowledge(ctx, result)
      expect(existsSync(path)).toBe(false)
      expect(ctx.db.prepare("SELECT state FROM mutations WHERE id=?").get(id)?.state).toBe(
        "completed",
      )
    })

    test("빈 파일을 새로 만들 때 게시 직전까지는 부재를 보존하고 게시 후에는 빈 파일을 보존한다", async () => {
      const waiting = await interrupt("before-go", "create")
      const before = await inspectInterruption(waiting.ctx, waiting.id)
      expect(before).toMatchObject({ state: "before", stage: "owned", current: { exists: false } })
      await acknowledge(waiting.ctx, before)
      expect(existsSync(waiting.path)).toBe(false)
      expect(existsSync(waiting.stage)).toBe(false)

      const { ctx, id, path } = await interrupt("published", "create")
      const after = await inspectInterruption(ctx, id)
      expect(after).toMatchObject({ state: "after", current: { exists: true, size: 0 } })
      await acknowledge(ctx, after)
      expect(readFileSync(path)).toEqual(Buffer.alloc(0))
    })

    for (const stop of ["before-go", "published"] as const) {
      testMutation(
        `규칙 최초 생성 중단(${stop})은 작업 위치에서만 확인하고 실제 결과와 준비본을 구별한다`,
        undefined,
        async (_, defer) => {
          const { ctx, id, path, stage } = await interrupt(stop, "rule-create", defer)
          const applied = stop === "published"
          const state = applied ? "after" : "before"
          const { view, pending } = await recoveryList(ctx)
          expect(view.interruptions).toMatchObject([{ id, path: "AGENTS.md", state, before: null }])
          const seen = pending.get(id)
          if (!seen) throw new Error("missing observation")
          expect(seen.stage).toBe(applied ? "none" : "owned")
          await expect(inspectInterruption({ ...ctx, sessionId: "s" }, id)).rejects.toThrow("stale")
          await acknowledge(ctx, seen)
          expect(existsSync(stage)).toBe(false)
          if (applied) expect(readFileSync(path)).toEqual(rules)
          else expect(existsSync(path)).toBe(false)
          expect(ctx.db.prepare("SELECT state FROM mutations WHERE id=?").get(id)?.state).toBe(
            applied ? "completed" : "cancelled",
          )
        },
      )
    }

    testMutation(
      "규칙 생성의 경로·부모·원본·결과·의도가 다르면 중단 확인을 거절한다",
      undefined,
      async (_, defer) => {
        const { ctx, id, path } = await interrupt("pending", "rule-create", defer)
        const { db, root, objects } = ctx
        writeFileSync(join(root.displayPath, "other"), original)
        const pre = await saveRef(ctx, await objects.capture(root, "other"))
        for (const patch of [
          "relativePath='WORKLOG.md'",
          "parentIdentity='1:2'",
          `preRef='${pre}'`,
          `preRef='${pre}', expectedRef=preRef`,
          "intent=json_set(intent,'$.sha256',indexRef)",
          "intent=json_set(intent,'$.kind','editor-save')",
          "intent=json_set(intent,'$.extra',1)",
        ]) {
          db.exec(`SAVEPOINT damage; UPDATE mutations SET ${patch}`)
          await expect(inspectInterruption(ctx, id), patch).rejects.toThrow("invalid")
          db.exec("ROLLBACK TO damage; RELEASE damage")
        }
        expect((await inspectInterruption(ctx, id)).state).toBe("before")
        expect(existsSync(path)).toBe(false)
      },
    )

    testMutation(
      "부분 복원의 게시 대상과 미시도 대상을 각각 확인해야 복원이 종결된다",
      10_000,
      async (_, defer) => {
        const { ctx, id, path, other, remaining, restoreId } = await interrupt(
          "published",
          "restore",
          defer,
        )
        const status =
          ctx.db.prepare(`SELECT r.state AS batch,i.state AS item FROM restores r JOIN restoreItems i ON i.restoreId=r.id
      WHERE r.id=? AND i.relativePath=?`)
        await acknowledge(ctx, await inspectInterruption(ctx, id))
        expect(status.get(restoreId, relativePath)).toEqual({ batch: "pending", item: "applied" })
        expect(readFileSync(path)).toEqual(changed)
        await acknowledge(ctx, await inspectInterruption(ctx, other))
        expect(status.get(restoreId, remaining)).toEqual({ batch: "completed", item: "cancelled" })
        expect(existsSync(join(ctx.root.displayPath, remaining))).toBe(false)
      },
    )

    test("확인 중 보존된 복원 근거가 바뀌면 분리 원본을 정리하지 않는다", async () => {
      const { ctx, id, held, path } = await interrupt("published", "restore")
      const observation = await inspectInterruption(ctx, id)
      ctx.db
        .prepare("UPDATE checkpoints SET sourceRef=?")
        .run(await saveRef(ctx, { exists: false }))
      await expect(acknowledge(ctx, observation)).rejects.toBeInstanceOf(DesktopError)
      await expect(inspectInterruption(ctx, id)).rejects.toBeInstanceOf(DesktopError)
      expect(readFileSync(held)).toEqual(original)
      expect(readFileSync(path)).toEqual(changed)
    })

    test("ID 기록 전에 남은 빈 준비본은 이름·내용이 맞아도 처리하지 않는다", async () => {
      const { ctx, id, path, stage } = await interrupt("ready", "create")
      const orphan = await inspectInterruption(ctx, id)
      expect(orphan).toMatchObject({ state: "conflict", stage: "unknown" })
      await expect(acknowledge(ctx, orphan)).rejects.toThrow("conflict")
      const stat = lstatSync(stage, { bigint: true })
      ctx.db
        .prepare("UPDATE mutations SET stagedIdentity=? WHERE id=?")
        .run(`${stat.dev}:${stat.ino}`, id)
      await expect(inspectInterruption(ctx, id)).rejects.toThrow("invalid")
      ctx.db.prepare("UPDATE mutations SET stagedIdentity=NULL WHERE id=?").run(id)
      expect(readFileSync(stage)).toEqual(Buffer.alloc(0))
      renameSync(stage, `${stage}.external`)
      await acknowledge(ctx, await inspectInterruption(ctx, id))
      expect(existsSync(path)).toBe(false)
      expect(readFileSync(`${stage}.external`)).toEqual(Buffer.alloc(0))
    })

    test("다른 중간 결과가 관찰된 영수증은 현재 바이트가 일치해도 덮어써 확정하지 않는다", async () => {
      const { ctx, id, path, held } = await interrupt("published")
      writeFileSync(path, "외부 편집")
      const intermediate = await ctx.objects.capture(ctx.root, relativePath)
      const prior = await saveRef(ctx, intermediate)
      ctx.db.prepare("UPDATE mutations SET observedRef=? WHERE id=?").run(prior, id)
      writeFileSync(path, changed)
      const observation = await inspectInterruption(ctx, id)
      expect(observation.state).toBe("conflict")
      await expect(acknowledge(ctx, observation)).rejects.toThrow("conflict")
      expect(readFileSync(held)).toEqual(original)
      expect(readFileSync(path)).toEqual(changed)
      expect(
        ctx.db.prepare("SELECT observedRef FROM mutations WHERE id=?").get(id)?.observedRef,
      ).toBe(prior)
    })

    test("준비본이 사라지거나 같은 바이트의 다른 ID로 바뀌면 확인을 중단한다", async () => {
      const { ctx, id, path, stage } = await interrupt("prepared")
      const prior = await inspectInterruption(ctx, id)
      renameSync(stage, `${stage}.moved`)
      await expect(acknowledge(ctx, prior)).rejects.toThrow("stale")
      const missing = await inspectInterruption(ctx, id)
      expect(missing).toMatchObject({ state: "conflict", stage: "none" })
      writeFileSync(stage, changed)
      const external = await inspectInterruption(ctx, id)
      expect(external).toMatchObject({ state: "conflict", stage: "unknown" })
      await expect(acknowledge(ctx, external)).rejects.toThrow("conflict")
      expect(readFileSync(stage)).toEqual(changed)
      expect(readFileSync(`${stage}.moved`)).toEqual(changed)
      expect(readFileSync(path)).toEqual(original)
    })

    test("같은 작업 위치에서 영수증 소유 세션이 바뀌어도 기존 확인을 재사용하지 않는다", async () => {
      const { ctx, id, path, held } = await interrupt("published")
      const observation = await inspectInterruption(ctx, id)
      ctx.db.exec("INSERT INTO sessions VALUES('other','w')")
      const other = { ...ctx, sessionId: "other" }
      await expect(inspectInterruption(other, id)).rejects.toThrow("stale")
      expect(() =>
        ctx.db.prepare("UPDATE mutations SET sessionId='other' WHERE id=?").run(id),
      ).toThrow()
      await expect(acknowledge(other, observation)).rejects.toThrow("stale")
      expect(readFileSync(held)).toEqual(original)
      expect(readFileSync(path)).toEqual(changed)
    })

    test("확인 중 인덱스가 바뀌면 현재 파일과 사용자 Stage, 분리본을 보존한다", async () => {
      const { ctx, id, path, held } = await interrupt("published", "git")
      const observation = await inspectInterruption(ctx, id)
      expect(observation.state).toBe("after")
      const work = ctx.root.displayPath
      git(work, "add", "--", relativePath)
      const index = join(work, ".git", "index")
      const staged = readFileSync(index)
      await expect(acknowledge(ctx, observation)).rejects.toThrow("stale")
      expect((await inspectInterruption(ctx, id)).state).toBe("conflict")
      expect(readFileSync(index)).toEqual(staged)
      expect(readFileSync(held)).toEqual(original)
      expect(readFileSync(path)).toEqual(changed)
    })

    test("같은 바이트의 외부 게시본과 링크가 더 생긴 분리본은 승인하지 않는다", async () => {
      const { ctx, id, path, held } = await interrupt("published")
      const prior = await inspectInterruption(ctx, id)
      renameSync(path, `${path}.published`)
      writeFileSync(path, changed)
      await expect(acknowledge(ctx, prior)).rejects.toThrow("stale")
      expect((await inspectInterruption(ctx, id)).state).toBe("conflict")
      linkSync(held, `${held}.external`)
      expect(await inspectInterruption(ctx, id)).toMatchObject({
        state: "conflict",
        held: "unknown",
      })
      expect(readFileSync(held)).toEqual(original)
      expect(readFileSync(`${held}.external`)).toEqual(original)
      expect(readFileSync(path)).toEqual(changed)
      expect(readFileSync(`${path}.published`)).toEqual(changed)
    })

    testMutation(
      "원본 CAS 손상과 권한 철회 모두 게시 대상과 분리본을 유지한다",
      10_000,
      async (_, defer) => {
        const { ctx, id, path, held } = await interrupt("published", "replace", defer)
        const prior = await inspectInterruption(ctx, id)
        const revoked = {
          ...ctx,
          assertAccess() {
            throw new DesktopError("denied")
          },
        }
        await expect(acknowledge(revoked, prior)).rejects.toThrow("denied")
        const fresh = await inspectInterruption(ctx, id)
        if (!fresh.before.exists) throw new Error("missing fixture")
        writeFileSync(join(ctx.objects.directory, fresh.before.sha256), "damaged")
        await expect(acknowledge(ctx, fresh)).rejects.toThrow("conflict")
        expect(readFileSync(path)).toEqual(changed)
        expect(readFileSync(held)).toEqual(original)
      },
    )

    testMutation(
      "분리본이 읽기 전용으로 바뀌면 원래 ID와 내용만으로 정리 대상으로 인정하지 않는다",
      10_000,
      async (_, defer) => {
        const { ctx, id, path, held } = await interrupt("published", "replace", defer)
        chmodSync(held, 0o444)
        try {
          const observation = await inspectInterruption(ctx, id)
          expect(observation).toMatchObject({ state: "conflict", held: "unknown" })
          await expect(acknowledge(ctx, observation)).rejects.toThrow("conflict")
          expect(readFileSync(path)).toEqual(changed)
          expect(readFileSync(held)).toEqual(original)
        } finally {
          chmodSync(held, 0o666)
        }
      },
    )

    testMutation(
      "정리 도우미가 분리본을 잠근 뒤 대상이 다시 편집되면 삭제 허가를 내지 않는다",
      10_000,
      async (_, defer) => {
        const { ctx, id, path, held } = await interrupt("published", "replace", defer)
        const observation = await inspectInterruption(ctx, id)
        let intervened = false
        ctx.assertAccess = () => {
          if (intervened) return
          try {
            readFileSync(held)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error
            writeFileSync(path, "새 편집")
            intervened = true
          }
        }
        await expect(acknowledge(ctx, observation)).rejects.toBeInstanceOf(DesktopError)
        expect(readFileSync(path, "utf8")).toBe("새 편집")
        expect(readFileSync(held)).toEqual(original)
      },
    )

    test("다시 열린 세션에서 원래 실행 세대와 일치하는 AI 쓰기만 확인한다", async () => {
      const { ctx, id, path, stage } = await interrupt("prepared", "ai")
      ctx.db.exec("UPDATE runs SET state='interrupted',endedAt=2")
      const before = await inspectInterruption(ctx, id)
      expect(before.state).toBe("before")
      ctx.db.prepare("UPDATE mutations SET generation=? WHERE id=?").run(ctx.generation, id)
      await expect(acknowledge(ctx, before)).rejects.toThrow("stale")
      await expect(inspectInterruption(ctx, id)).rejects.toThrow("conflict")
      expect(readFileSync(path)).toEqual(original)
      expect(readFileSync(stage)).toEqual(changed)
    })
  },
)
