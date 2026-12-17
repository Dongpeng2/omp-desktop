import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, onTestFinished, test, vi } from "vitest"
import type { ToolCall } from "../../shared/tools"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { RulePreview } from "../omp/project-rules"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import { RememberedReads } from "../tools/disclosure"
import { fileAction } from "../tools/file-action"
import { captureIndex } from "./git-index"
import { acknowledge } from "./interrupted"
import { recoveryList } from "./list"
import {
  afterMutations,
  type Defer,
  objectHelper as helper,
  testMutation,
} from "./object-helper.fixture"
import { Objects, scan } from "./objects"
import { type Context, type Manifest, saveRef, type Write } from "./records"
import { publish } from "./writer"

let suite: string

function setup(defer: Defer = onTestFinished) {
  const dir = mkdtempSync(join(suite, "case-"))
  const cwd = join(dir, "작업 폴더")
  const data = join(dir, "private")
  mkdirSync(cwd)
  mkdirSync(data)
  const db = openDatabase(data)
  defer(() => db.close())
  const projects = new Projects(db)
  const { projectId, workspaceId } = projects.accept(projects.candidate(cwd).candidateId)
  const sessionId = randomUUID()
  db.prepare("INSERT INTO sessions VALUES (?,?)").run(sessionId, workspaceId)
  const root = inspectRoot(cwd)
  const objects = new Objects(data, helper)
  let permitted = true
  const ctx: Context = {
    db,
    projectId,
    workspaceId,
    sessionId,
    root,
    repository: undefined,
    objects,
    helper,
    generation: randomUUID(),
    assertAccess() {
      if (!permitted) throw new DesktopError("stale")
    },
  }
  async function edit(relativePath: string, after: Buffer | null): Promise<Write> {
    return {
      actor: { kind: "editor-save", draftId: randomUUID(), revision: 1 },
      relativePath,
      parentIdentity: root.identity,
      before: await objects.capture(root, relativePath),
      after,
      index: { git: false },
    }
  }
  async function checkpoint(state: "ready" | "completed" = "ready") {
    const runId = randomUUID()
    const id = randomUUID()
    db.prepare("INSERT INTO runs(id,sessionId,state,startedAt) VALUES(?,?,?,1)").run(
      runId,
      sessionId,
      state === "ready" ? "running" : "completed",
    )
    const manifest: Manifest = {
      version: 1,
      id,
      runId,
      sessionId,
      projectId,
      workspaceId,
      generation: ctx.generation,
      rootIdentity: root.identity,
      index: await captureIndex(root, ctx.repository, objects),
      tree: await scan(root, objects),
    }
    db.prepare("INSERT INTO checkpoints VALUES(?,?,?,2,?)").run(
      id,
      runId,
      state,
      await saveRef(ctx, manifest),
    )
    return manifest
  }
  function git(...args: string[]) {
    ctx.repository = root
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
  return {
    ctx,
    db,
    cwd,
    objects,
    edit,
    checkpoint,
    git,
    revoke: () => {
      permitted = false
    },
  }
}

describe.runIf(process.platform === "win32" && process.arch === "x64")(
  "R10 · 보호 원장 게시",
  () => {
    beforeAll(() => {
      suite = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-writer-")))
    })
    afterMutations(() => rmSync(suite, { recursive: true, force: true }))

    test("R05-AC2·R10-AC1 읽기는 별도 보존 없이, 정확한 변경을 승인한 뒤에만 보호 기록과 함께 쓴다", async () => {
      const { ctx, cwd, db, checkpoint } = setup()
      const path = "한글.md",
        absolute = join(cwd, path)
      writeFileSync(absolute, "메모")
      const digest = hash("sha256", "메모")
      const remembered = new RememberedReads()
      const call: ToolCall = { id: randomUUID(), name: "desk_read", started: 20, status: "running" }
      const confirm = vi.fn(async () => true)
      const effect = { check: () => ctx.assertAccess(), call, confirm }
      const host = {
        id: "H1",
        toolCallId: "read-1",
        input: { toolName: "desk_read" as const, args: { path } },
      }
      const read = () => fileAction(ctx, undefined, "always-ask-cached", remembered, host, effect)
      await expect(read()).resolves.toBe(`sha256:${digest}\n메모`)
      await read()
      expect(confirm).toHaveBeenCalledOnce()
      expect(existsSync(join(ctx.objects.directory, digest))).toBe(false)
      writeFileSync(absolute, "다른 메모")
      await read()
      expect(confirm).toHaveBeenCalledTimes(2)
      const point = await checkpoint()
      const change = {
        id: "H2",
        toolCallId: "write-1",
        input: {
          toolName: "desk_change" as const,
          args: { path, before: digest, text: "새 내용" },
        },
      }
      const update = () => fileAction(ctx, point, "always-ask", remembered, change, effect)
      await expect(update()).rejects.toThrow("conflict")
      expect(confirm).toHaveBeenCalledTimes(2)
      change.input.args.before = hash("sha256", "다른 메모")
      call.name = "desk_change"
      await update()
      expect(confirm).toHaveBeenLastCalledWith({
        kind: "write",
        path,
        before: "다른 메모",
        after: "새 내용",
      })
      expect(readFileSync(absolute, "utf8")).toBe("새 내용")
      expect(call.applied).toEqual({
        path,
        before: change.input.args.before,
        after: hash("sha256", "새 내용"),
      })
      expect(
        JSON.parse(String(db.prepare("SELECT intent FROM mutations").get()?.intent)),
      ).toMatchObject({ callId: "H2", toolCallId: "write-1" })
    })

    test("R05-AC2 읽기 승인 전에 파일이 바뀌거나 쓰기 확인 직후 권한이 사라지면 결과도 기록도 넘기지 않는다", async () => {
      const { ctx, cwd, db, checkpoint, revoke } = setup()
      const path = "note.txt",
        absolute = join(cwd, path)
      writeFileSync(absolute, "before")
      const reads = new RememberedReads()
      const call: ToolCall = { id: randomUUID(), name: "desk_read", started: 1, status: "running" }
      const effect = {
        call,
        check: () => ctx.assertAccess(),
        confirm: async () => {
          writeFileSync(absolute, "changed")
          return true
        },
      }
      const read = {
        id: "H1",
        toolCallId: "R",
        input: { toolName: "desk_read" as const, args: { path } },
      }
      await expect(
        fileAction(ctx, undefined, "always-ask-cached", reads, read, effect),
      ).rejects.toThrow("conflict")
      expect(reads.any).toBe(false)
      writeFileSync(absolute, "api_key=SENSITIVE_VALUE")
      await expect(fileAction(ctx, undefined, "yolo", reads, read, effect)).rejects.toThrow(
        "denied",
      )
      writeFileSync(absolute, "changed")
      const write = {
        id: "H2",
        toolCallId: "W",
        input: {
          toolName: "desk_change" as const,
          args: { path, before: hash("sha256", "changed"), text: null },
        },
      }
      const point = await checkpoint()
      effect.confirm = async () => {
        revoke()
        return false
      }
      await expect(fileAction(ctx, point, "always-ask", reads, write, effect)).rejects.toThrow(
        "stale",
      )
      expect(readFileSync(absolute, "utf8")).toBe("changed")
      expect(db.prepare("SELECT * FROM mutations").get()).toBeUndefined()
    })
    testMutation(
      "R10·R12-AC9 검토 값과 해시를 안다고 새 규칙을 게시할 수 없다",
      undefined,
      async (_, defer) => {
        const { ctx, db, cwd, edit } = setup(defer)
        const result = Buffer.from("# 규칙\n")
        const ordinary = await edit("AGENTS.md", result)
        const forged: Write = {
          ...ordinary,
          actor: {
            kind: "rule-create",
            reviewId: randomUUID(),
            planId: randomUUID(),
            sha256: hash("sha256", result),
          },
        }
        const workspace = { ...ctx, sessionId: null }
        await expect(publish(ctx, [forged])).rejects.toThrow("denied")
        for (const write of [
          ordinary,
          forged,
          forged,
          { ...forged, relativePath: "docs/AGENTS.md" },
          { ...forged, relativePath: "WORKLOG.md" },
          { ...forged, after: null },
        ]) {
          await expect(publish(workspace, [write])).rejects.toThrow("denied")
        }
        expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false)
        writeFileSync(join(cwd, "AGENTS.md"), "다른 편집")
        const existing = await edit("AGENTS.md", result)
        await expect(publish(workspace, [{ ...existing, actor: forged.actor }])).rejects.toThrow(
          "denied",
        )
        expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toBe("다른 편집")
        expect(db.prepare("SELECT 1 FROM mutations").get()).toBeUndefined()
      },
    )
    test("미선택 대화 없이 작업 위치만으로 저장하고 대화 명의의 편집과 작업 위치 명의의 AI 요청은 거절한다", async () => {
      const { ctx, db, cwd, edit, checkpoint } = setup()
      const file = join(cwd, "기존")
      writeFileSync(file, "old")
      const change = await edit("기존", Buffer.from("user"))
      await expect(publish(ctx, [change])).rejects.toThrow("denied")
      const editor = { ...ctx, sessionId: null }
      const point = await checkpoint()
      await expect(
        publish(editor, [
          {
            ...change,
            actor: {
              kind: "ai-write",
              checkpointId: point.id,
              runId: point.runId,
              toolCallId: "call",
              callId: "one",
              argsHash: hash("sha256", "user"),
            },
          },
        ]),
      ).rejects.toThrow("denied")
      db.exec("DELETE FROM checkpoints;DELETE FROM runs;DELETE FROM sessions")
      await publish(editor, [change])
      expect(readFileSync(file, "utf8")).toBe("user")
      expect(db.prepare("SELECT sessionId,workspaceId FROM mutations").all()).toEqual([
        { sessionId: null, workspaceId: ctx.workspaceId },
      ])
    })
    for (const [phase, state] of [
      ["pending", "before"],
      ["ready", "before"],
      ["prepared", "before"],
      ["detached", "after"],
      ["published", "after"],
    ] as const) {
      testMutation(
        `R10·R12-AC10 새 규칙 ${phase} 직후 중단을 작업 위치에서 ${state}로 대조한다`,
        undefined,
        async (_, defer) => {
          const { ctx, db, cwd } = setup(defer)
          const workspace = { ...ctx, sessionId: null }
          const target = { projectId: ctx.projectId, workspaceId: ctx.workspaceId }
          const preview = new RulePreview(
            () => workspace,
            () => "ko",
          )
          const { reviewId } = await preview.inspect(target)
          const { planId } = await preview.compare({ ...target, reviewId, keys: ["tdd"] })
          const request = { ...target, reviewId, planId, document: "AGENTS.md" as const }
          const path = join(cwd, request.document)
          const item = db.prepare(
            "SELECT id,state,stagedName,detachedName FROM mutations WHERE kind='editor-save'",
          )
          let interrupted = false
          const stop = () => {
            if (!interrupted && item.get()?.state === phase) {
              interrupted = true
              throw new DesktopError("stale")
            }
          }
          let expected = ""
          const confirm = async (_owner: unknown, _name: unknown, text: string) => {
            expected = text
          }
          await expect(preview.create(request, confirm, stop)).resolves.toEqual({
            status: "uncertain",
          })
          expect(interrupted).toBe(true)
          const receipt = item.get()
          if (!receipt || typeof receipt.id !== "string") throw Error("새 문서 기록 누락")
          expect(receipt.state).toBe(phase)
          const { view, pending } = await recoveryList(workspace)
          expect(view.interruptions).toMatchObject([
            { id: receipt.id, path: request.document, state },
          ])
          const observed = pending.get(receipt.id)
          if (!observed) throw Error("복구 대상 누락")
          await acknowledge(workspace, observed)
          const applied = state === "after"
          expect(item.get()?.state).toBe(applied ? "completed" : "cancelled")
          expect(existsSync(path)).toBe(applied)
          if (applied) expect(readFileSync(path, "utf8")).toBe(expected)
          expect(existsSync(join(cwd, String(receipt.stagedName)))).toBe(false)
          expect(existsSync(join(cwd, String(receipt.detachedName)))).toBe(false)
          await expect(preview.create(request, confirm, stop)).rejects.toThrow("stale")
        },
      )
    }
    test("편집기 저장은 원본과 실제 게시 정체를 별도로 보존한다", async () => {
      const { ctx, db, cwd, objects, edit } = setup()
      const file = join(cwd, "한글.txt")
      const before = Buffer.from("원본\r\n")
      const after = Buffer.from([0, 255, 13, 10])
      writeFileSync(file, before)
      const write = await edit("한글.txt", after)
      const [id] = await publish({ ...ctx, sessionId: null }, [write])
      const row = db.prepare("SELECT * FROM mutations").get()
      const actual = await objects.capture(ctx.root, "한글.txt")
      expect(readFileSync(file)).toEqual(after)
      expect(row).toMatchObject({
        id,
        kind: "editor-save",
        state: "completed",
        intent: JSON.stringify(write.actor),
        stagedName: `.omp-desktop-${id}.stage`,
        detachedName: `.omp-desktop-${id}.held`,
        stagedIdentity: actual.exists && actual.identity,
      })
      expect(await objects.get(hash("sha256", before))).toEqual(before)
      const ref = async (key: string) =>
        JSON.parse((await objects.get(String(row?.[key]))).toString())
      expect(await ref("preRef")).toEqual(write.before)
      expect(await ref("expectedRef")).toEqual({
        exists: true,
        size: 4,
        sha256: hash("sha256", after),
      })
      expect(await ref("observedRef")).toEqual(actual)
      expect(await ref("indexRef")).toEqual({ git: false })
    })

    test("아직 입력 전인 편집기와 닫은 뒤 남은 초안만 AI 교체에서 제외한다", async () => {
      const { ctx, db, cwd, edit, checkpoint } = setup()
      const file = join(cwd, "note.txt")
      writeFileSync(file, "disk")
      const { id, runId } = await checkpoint()
      async function change(path: string) {
        const write = await edit(path, Buffer.from("answer"))
        write.actor = {
          kind: "ai-write",
          checkpointId: id,
          runId,
          toolCallId: randomUUID(),
          callId: randomUUID(),
          argsHash: hash("sha256", "args"),
        }
        return publish(ctx, [write])
      }
      db.prepare(
        "INSERT INTO editorDrafts VALUES ('draft',?,?,'note.txt','NOTE.TXT','v1',1,X'FF',1)",
      ).run(ctx.workspaceId, ctx.root.identity)
      await expect(change("note.txt")).rejects.toThrow("conflict")
      expect(readFileSync(file, "utf8")).toBe("disk")
      await change("another.txt")
      expect(readFileSync(join(cwd, "another.txt"), "utf8")).toBe("answer")
      db.prepare("DELETE FROM editorDrafts WHERE draftId='draft'").run()
      db.prepare("INSERT INTO openEditor VALUES (?,?)").run(ctx.root.identity, "NOTE.TXT")
      await expect(change("note.txt")).rejects.toThrow("conflict")
      expect(readFileSync(file, "utf8")).toBe("disk")
      db.exec("DELETE FROM openEditor")
      await change("note.txt")
      expect(readFileSync(file, "utf8")).toBe("answer")
    })

    test("AI는 현재 세대의 실행과 보호 범위에 묶이고 같은 도구 호출로 다시 쓸 수 없다", async () => {
      const { ctx, db, cwd, edit, checkpoint } = setup()
      const { id, runId } = await checkpoint()
      const write = await edit("add", Buffer.alloc(0))
      write.actor = {
        kind: "ai-write",
        checkpointId: id,
        runId,
        toolCallId: "tool",
        callId: "call",
        argsHash: hash("sha256", "args"),
      }
      await expect(publish({ ...ctx, generation: randomUUID() }, [write])).rejects.toBeInstanceOf(
        DesktopError,
      )
      db.prepare("UPDATE runs SET state='interrupted'").run()
      await expect(publish(ctx, [write])).rejects.toBeInstanceOf(DesktopError)
      db.prepare("UPDATE runs SET state='running'").run()
      expect(db.prepare("SELECT id FROM mutations").get()).toBeUndefined()
      const [mutation] = await publish(ctx, [write])
      expect(db.prepare("SELECT * FROM mutations").get()).toMatchObject({
        id: mutation,
        runId,
        checkpointId: id,
        generation: ctx.generation,
        toolCallId: "tool",
        state: "completed",
        intent: JSON.stringify(write.actor),
      })
      const retry = await edit("add", Buffer.from("다른 내용"))
      await expect(publish(ctx, [{ ...retry, actor: write.actor }])).rejects.toBeInstanceOf(
        DesktopError,
      )
      expect(readFileSync(join(cwd, "add"))).toEqual(Buffer.alloc(0))
    })

    test("복원은 모든 대상을 순서대로 한 번만 적용하고 역복원은 이전 복원의 적용 경로만 허용한다", async () => {
      const { ctx, db, cwd, edit, checkpoint } = setup()
      const { id } = await checkpoint("completed")
      const a = join(cwd, "a"),
        b = join(cwd, "b")
      writeFileSync(a, "기존")
      const restoreId = randomUUID()
      const source = { kind: "restore" as const, checkpointId: id, sourceId: id, restoreId }
      const remove = await edit("a", null)
      const create = await edit("b", Buffer.alloc(0))
      remove.actor = { ...source, changeIds: [randomUUID()] }
      create.actor = { ...source, changeIds: [randomUUID()] }
      const ids = await publish(ctx, [remove, create])
      expect(existsSync(a)).toBe(false)
      expect(readFileSync(b)).toEqual(Buffer.alloc(0))
      expect(db.prepare("SELECT * FROM mutations ORDER BY ordinal").all()).toMatchObject([
        {
          id: ids[0],
          relativePath: "a",
          ordinal: 0,
          sourceId: id,
          restoreId,
          state: "completed",
          stagedIdentity: null,
        },
        { id: ids[1], relativePath: "b", ordinal: 1, sourceId: id, restoreId, state: "completed" },
      ])
      expect(db.prepare("SELECT * FROM restoreItems ORDER BY relativePath").all()).toMatchObject([
        {
          restoreId,
          relativePath: "a",
          state: "applied",
          preHash: hash("sha256", "기존"),
          expectedHash: "absent",
        },
        {
          restoreId,
          relativePath: "b",
          state: "applied",
          preHash: "absent",
          expectedHash: hash("sha256", ""),
        },
      ])
      expect(db.prepare("SELECT state FROM restores WHERE id=?").get(restoreId)).toEqual({
        state: "completed",
      })
      const putBack = await edit("a", Buffer.from("기존"))
      await expect(publish(ctx, [{ ...putBack, actor: remove.actor }])).rejects.toBeInstanceOf(
        DesktopError,
      )
      putBack.actor = {
        kind: "restore-undo",
        sourceId: restoreId,
        checkpointId: id,
        restoreId: randomUUID(),
        changeIds: [randomUUID()],
      }
      await expect(publish(ctx, [{ ...putBack, relativePath: "other" }])).rejects.toBeInstanceOf(
        DesktopError,
      )
      await publish(ctx, [putBack])
      expect(readFileSync(a, "utf8")).toBe("기존")
      expect(
        db
          .prepare("SELECT sourceId,kind,state FROM mutations WHERE restoreId=?")
          .get(putBack.actor.restoreId),
      ).toEqual({ sourceId: restoreId, kind: "restore-undo", state: "completed" })
    })

    test("두 번째 대상이 바뀌거나 변경이 없는 복원은 첫 대상 예약 전 전체를 거절한다", async () => {
      const { ctx, db, cwd, edit, checkpoint } = setup()
      const { id } = await checkpoint("completed")
      const a = join(cwd, "a"),
        b = join(cwd, "b")
      writeFileSync(a, "첫째")
      writeFileSync(b, "둘째")
      const source = {
        kind: "restore" as const,
        checkpointId: id,
        sourceId: id,
        restoreId: randomUUID(),
      }
      const first = await edit("a", Buffer.from("변경"))
      first.actor = { ...source, changeIds: [randomUUID()] }
      const second = await edit("b", Buffer.from("다른 값"))
      second.actor = { ...source, changeIds: [randomUUID()] }
      writeFileSync(b, "외부")
      await expect(publish(ctx, [first, second])).rejects.toBeInstanceOf(DesktopError)
      writeFileSync(b, "둘째")
      await expect(
        publish(ctx, [first, { ...second, after: Buffer.from("둘째") }]),
      ).rejects.toBeInstanceOf(DesktopError)
      expect(db.prepare("SELECT id FROM restores").get()).toBeUndefined()
      expect(db.prepare("SELECT id FROM mutations").get()).toBeUndefined()
      expect(readFileSync(a, "utf8")).toBe("첫째")
      expect(readFileSync(b, "utf8")).toBe("둘째")
    })

    test("도우미가 준비한 뒤 원본 보관 바이트가 손상되면 분리도 완료 처리도 하지 않는다", async () => {
      const { ctx, db, cwd, objects, edit } = setup()
      const path = join(cwd, "original")
      writeFileSync(path, "old")
      const write = await edit("original", Buffer.from("new"))
      let damaged = false
      ctx.assertAccess = () => {
        if (!damaged && db.prepare("SELECT 1 FROM mutations WHERE state='ready'").get()) {
          damaged = true
          writeFileSync(join(objects.directory, hash("sha256", "old")), "bad")
        }
      }
      await expect(publish({ ...ctx, sessionId: null }, [write])).rejects.toBeInstanceOf(
        DesktopError,
      )
      expect(damaged).toBe(true)
      expect(readFileSync(path, "utf8")).toBe("old")
      const row = db.prepare("SELECT * FROM mutations").get()
      expect(row).toMatchObject({
        state: "ready",
        observedRef: null,
        stagedIdentity: expect.any(String),
      })
      expect(readFileSync(join(cwd, String(row?.stagedName)), "utf8")).toBe("new")
      expect(existsSync(join(cwd, String(row?.detachedName)))).toBe(false)
    })

    test("원본 분리 후 권한 철회는 나머지 예약을 남기고 대소문자 별칭도 잠근다", async () => {
      const { ctx, db, cwd, edit, checkpoint, revoke } = setup()
      const { id } = await checkpoint("completed")
      const restoreId = randomUUID()
      const writes: Write[] = []
      for (const name of ["a", "b", "c"]) {
        writeFileSync(join(cwd, name), "old")
        const write = await edit(name, Buffer.from("new"))
        write.actor = {
          kind: "restore",
          checkpointId: id,
          sourceId: id,
          restoreId,
          changeIds: [randomUUID()],
        }
        writes.push(write)
      }
      const access = ctx.assertAccess
      await expect(
        publish(
          {
            ...ctx,
            assertAccess() {
              if (db.prepare("SELECT 1 FROM mutations WHERE ordinal=1 AND state='prepared'").get())
                revoke()
              access()
            },
          },
          writes,
        ),
      ).rejects.toMatchObject({ code: "stale" })
      expect(db.prepare("SELECT state FROM restores").get()).toEqual({ state: "pending" })
      expect(db.prepare("SELECT state FROM restoreItems ORDER BY relativePath").all()).toEqual([
        { state: "applied" },
        { state: "pending" },
        { state: "pending" },
      ])
      const rows = db.prepare("SELECT * FROM mutations ORDER BY ordinal").all()
      expect(rows).toMatchObject([
        { state: "completed" },
        { state: "prepared", observedRef: null },
        { state: "pending", stagedIdentity: null },
      ])
      expect(readFileSync(join(cwd, "a"), "utf8")).toBe("new")
      expect(existsSync(join(cwd, "b"))).toBe(false)
      expect(readFileSync(join(cwd, String(rows[1]?.detachedName)), "utf8")).toBe("old")
      expect(readFileSync(join(cwd, String(rows[1]?.stagedName)), "utf8")).toBe("new")
      expect(readFileSync(join(cwd, "c"), "utf8")).toBe("old")
      const current = {
        ...ctx,
        generation: randomUUID(),
        assertAccess() {
          if (!db.isOpen) throw new DesktopError("stale")
        },
      }
      await expect(
        publish({ ...current, sessionId: null }, [await edit("B", Buffer.from("unrelated"))]),
      ).rejects.toBeInstanceOf(DesktopError)
      expect(existsSync(join(cwd, "b"))).toBe(false)
      const undo = await edit("a", Buffer.from("old"))
      undo.actor = {
        kind: "restore-undo",
        checkpointId: id,
        sourceId: restoreId,
        restoreId: randomUUID(),
        changeIds: [randomUUID()],
      }
      await publish(current, [undo])
      expect(readFileSync(join(cwd, "a"), "utf8")).toBe("old")
      expect(existsSync(join(cwd, "b"))).toBe(false)
    })

    test("부분 스테이징은 유지하고 준비 중 인덱스가 잠기면 원본을 분리하지 않는다", async () => {
      const { ctx, db, cwd, objects, edit, git } = setup()
      git("init", "-q")
      const file = join(cwd, "target"),
        idx = join(cwd, ".git", "index")
      writeFileSync(file, "staged")
      git("add", "target")
      writeFileSync(file, "external")
      const bytes = readFileSync(idx)
      const index = await captureIndex(ctx.root, ctx.repository, objects)
      await publish({ ...ctx, sessionId: null }, [
        { ...(await edit("target", Buffer.from("saved"))), index },
      ])
      expect(readFileSync(idx)).toEqual(bytes)
      expect(readFileSync(file, "utf8")).toBe("saved")
      ctx.assertAccess = () => {
        if (
          db.prepare("SELECT 1 FROM mutations WHERE state='ready'").get() &&
          !existsSync(`${idx}.lock`)
        )
          writeFileSync(`${idx}.lock`, "busy")
      }
      await expect(
        publish({ ...ctx, sessionId: null }, [
          { ...(await edit("target", Buffer.from("blocked"))), index },
        ]),
      ).rejects.toMatchObject({ code: "conflict" })
      expect(readFileSync(`${idx}.lock`, "utf8")).toBe("busy")
      expect(readFileSync(idx)).toEqual(bytes)
      expect(readFileSync(file, "utf8")).toBe("saved")
    })

    test("등록된 서브모듈의 빈 폴더도 편집기로 수정하지 않는다", async () => {
      const { ctx, db, cwd, objects, edit, git } = setup()
      git("init", "-q")
      git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`)
      const sub = join(cwd, "sub")
      mkdirSync(sub)
      const index = await captureIndex(ctx.root, ctx.repository, objects)
      writeFileSync(join(sub, "file"), "unchanged")
      const write = await edit("sub/file", Buffer.from("user"))
      write.index = index
      write.parentIdentity = inspectRoot(sub).identity
      await expect(publish({ ...ctx, sessionId: null }, [write])).rejects.toBeInstanceOf(
        DesktopError,
      )
      expect(db.prepare("SELECT id FROM mutations").get()).toBeUndefined()
      expect(readFileSync(join(sub, "file"), "utf8")).toBe("unchanged")
    })

    test("역복원은 앞 원장의 출처와 직전 보관본까지 일치해야 시작한다", async () => {
      const { ctx, db, cwd, objects, edit, checkpoint } = setup()
      const { id } = await checkpoint("completed")
      const file = join(cwd, "target")
      writeFileSync(file, "old")
      const restore = await edit("target", Buffer.from("new"))
      const restoreId = randomUUID()
      restore.actor = {
        kind: "restore",
        checkpointId: id,
        sourceId: id,
        restoreId,
        changeIds: [randomUUID()],
      }
      await publish(ctx, [restore])
      const undo = await edit("target", Buffer.from("old"))
      undo.actor = {
        kind: "restore-undo",
        checkpointId: id,
        sourceId: restoreId,
        restoreId: randomUUID(),
        changeIds: [randomUUID()],
      }
      db.prepare("UPDATE mutations SET intent=? WHERE restoreId=?").run(
        JSON.stringify({ ...restore.actor, sourceId: randomUUID() }),
        restoreId,
      )
      await expect(publish(ctx, [undo])).rejects.toBeInstanceOf(DesktopError)
      db.prepare("UPDATE mutations SET intent=? WHERE restoreId=?").run(
        JSON.stringify(restore.actor),
        restoreId,
      )
      writeFileSync(join(objects.directory, hash("sha256", "old")), "bad")
      await expect(publish(ctx, [undo])).rejects.toBeInstanceOf(DesktopError)
      expect(db.prepare("SELECT id FROM restores").all()).toEqual([{ id: restoreId }])
      expect(readFileSync(file, "utf8")).toBe("new")
    })

    test.each([
      "기준 뒤 제자리 편집",
      "실행 중 새 파일 제자리 편집",
      "다른 세션이 게시",
      "에디터가 같은 파일을 교체",
    ])("AI 쓰기 전 외부 변경값으로 다시 승인할 수 없다: %s", async (which) => {
      const { ctx, db, cwd, edit, checkpoint } = setup()
      const path = join(cwd, "target")
      if (which !== "실행 중 새 파일 제자리 편집") writeFileSync(path, "start")
      const point = await checkpoint()
      const make = async (value: string, origin = point): Promise<Write> => ({
        ...(await edit("target", Buffer.from(value))),
        actor: {
          kind: "ai-write",
          checkpointId: origin.id,
          runId: origin.runId,
          toolCallId: randomUUID(),
          callId: randomUUID(),
          argsHash: hash("sha256", value),
        },
      })
      if (which === "실행 중 새 파일 제자리 편집") await publish(ctx, [await make("start")])
      if (which === "다른 세션이 게시") {
        const other = { ...ctx, sessionId: randomUUID(), generation: randomUUID() }
        db.prepare("INSERT INTO sessions VALUES (?,?)").run(other.sessionId, ctx.workspaceId)
        const runId = randomUUID(),
          id = randomUUID()
        const next = {
          ...point,
          id,
          runId,
          sessionId: other.sessionId,
          generation: other.generation,
        }
        db.prepare("INSERT INTO runs(id,sessionId,state,startedAt) VALUES(?,?,'running',2)").run(
          runId,
          other.sessionId,
        )
        db.prepare("INSERT INTO checkpoints VALUES(?,?,'ready',3,?)").run(
          id,
          runId,
          await saveRef(other, next),
        )
        await publish(other, [await make("other", next)])
      } else if (which === "에디터가 같은 파일을 교체")
        await publish({ ...ctx, sessionId: null }, [await edit("target", Buffer.from("other"))])
      else writeFileSync(path, "other")
      await expect(publish(ctx, [await make("overwrite")])).rejects.toThrow("conflict")
      expect(readFileSync(path, "utf8")).toBe("other")
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM mutations WHERE state!='completed'").get(),
      ).toEqual({ n: 0 })
    })

    test("같은 AI 실행의 직전 게시만 기준으로 생성·삭제·재생성·덮어쓰기를 이어간다", async () => {
      const { ctx, edit, checkpoint, cwd } = setup()
      const { id, runId } = await checkpoint()
      for (const text of ["first", null, "again", "last"]) {
        const op = await edit("item", text === null ? null : Buffer.from(text))
        op.actor = {
          kind: "ai-write",
          checkpointId: id,
          runId,
          toolCallId: randomUUID(),
          callId: randomUUID(),
          argsHash: hash("sha256", text ?? "delete"),
        }
        await publish(ctx, [op])
        if (text === null) expect(existsSync(join(cwd, "item"))).toBe(false)
        else expect(readFileSync(join(cwd, "item"), "utf8")).toBe(text)
      }
    })
    test("체크포인트에 없던 외부 파일은 AI가 덮지 못하고 이 실행이 생성한 파일만 이어서 고친다", async () => {
      const { ctx, db, cwd, edit, checkpoint } = setup()
      const { id, runId } = await checkpoint()
      const file = join(cwd, "late")
      writeFileSync(file, "external")
      function ai(): Write["actor"] {
        return {
          kind: "ai-write",
          checkpointId: id,
          runId,
          toolCallId: randomUUID(),
          callId: randomUUID(),
          argsHash: hash("sha256", "args"),
        }
      }
      await expect(
        publish(ctx, [{ ...(await edit("late", Buffer.from("bad"))), actor: ai() }]),
      ).rejects.toBeInstanceOf(DesktopError)
      expect(readFileSync(file, "utf8")).toBe("external")
      expect(db.prepare("SELECT * FROM mutations").get()).toBeUndefined()
      await publish(ctx, [{ ...(await edit("mine", Buffer.from("first"))), actor: ai() }])
      await publish(ctx, [{ ...(await edit("mine", Buffer.from("second"))), actor: ai() }])
      expect(readFileSync(join(cwd, "mine"), "utf8")).toBe("second")
    })

    test("게시 직후 제3자가 만든 같은 예약 이름은 삭제하거나 정상 완료로 간주하지 않는다", async () => {
      const { ctx, db, cwd, edit } = setup()
      const file = join(cwd, "target")
      writeFileSync(file, "old")
      let foreign: string | undefined
      ctx.assertAccess = () => {
        const published = db
          .prepare("SELECT stagedName FROM mutations WHERE state='published'")
          .get()
        if (!foreign && published) {
          foreign = join(cwd, String(published.stagedName))
          writeFileSync(foreign, "foreign", { flag: "wx" })
        }
      }
      await expect(
        publish({ ...ctx, sessionId: null }, [await edit("target", Buffer.from("new"))]),
      ).rejects.toBeInstanceOf(DesktopError)
      expect(readFileSync(file, "utf8")).toBe("new")
      expect(foreign && readFileSync(foreign, "utf8")).toBe("foreign")
      expect(db.prepare("SELECT state,observedRef FROM mutations").get()).toEqual({
        state: "published",
        observedRef: null,
      })
    })

    test("예약 뒤 실행 기준이 손상되면 도우미 게시로 넘어가지 않는다", async () => {
      const { ctx, db, cwd, objects, edit, checkpoint } = setup()
      const file = join(cwd, "target")
      writeFileSync(file, "old")
      const { id, runId } = await checkpoint()
      const write = await edit("target", Buffer.from("new"))
      write.actor = {
        kind: "ai-write",
        checkpointId: id,
        runId,
        toolCallId: "tool",
        callId: "call",
        argsHash: hash("sha256", "args"),
      }
      const point = db.prepare("SELECT sourceRef FROM checkpoints WHERE id=?").get(id)
      let changed = false
      ctx.assertAccess = () => {
        if (!changed && db.prepare("SELECT 1 FROM mutations WHERE state='pending'").get()) {
          changed = true
          writeFileSync(join(objects.directory, String(point?.sourceRef)), "bad")
        }
      }
      await expect(publish(ctx, [write])).rejects.toBeInstanceOf(DesktopError)
      expect(changed).toBe(true)
      expect(readFileSync(file, "utf8")).toBe("old")
      expect(db.prepare("SELECT observedRef FROM mutations").get()).toEqual({ observedRef: null })
    })
  },
)
