import { spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, onTestFailed } from "vitest"
import { failurePhases } from "../../../tests/fixtures/failure-phases"
import { openDatabase } from "../database"
import { RulePreview } from "../omp/project-rules"
import { inspectRoot } from "../paths"
import { acknowledge, inspectInterruption } from "./interrupted"
import { recoveryList } from "./list"
import type { Helper, Phase } from "./mutation"
import { type Defer, objectHelper, testMutation } from "./object-helper.fixture"
import { Objects } from "./objects"
import { expected, readRef, type WorkspaceContext } from "./records"
import { fileRef, indexRef } from "./types"

const owner = resolve("src/main/protection/rule-create-interruption.fixture.ts")
const runner = `
const {createJiti} = require("node:module").createRequire(require.resolve("vite"))("jiti")
createJiti(process.argv[1], {fsCache:false}).import(process.argv[1])`

function setup(defer: Defer) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "rule-stop-")))
  defer(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }))
  const data = join(base, "data")
  const work = join(base, "work")
  mkdirSync(data)
  const git = join(work, ".git")
  mkdirSync(join(git, "objects"), { recursive: true })
  mkdirSync(join(git, "refs"))
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(git, "config"), "[core]\nrepositoryformatversion = 0\nbare = false\n")
  const root = inspectRoot(work)
  const projectId = randomUUID()
  const workspaceId = randomUUID()
  using db = openDatabase(data)
  db.prepare(`INSERT INTO projects(id,rootKey,displayPath,name,trustedIdentity,sortOrder)
    VALUES(?,?,?,'fixture',?,0)`).run(projectId, root.rootKey, work, root.identity)
  db.prepare(`INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity)
    VALUES(?,?,'local',?,?,?)`).run(workspaceId, projectId, root.rootKey, work, root.identity)
  db.prepare("INSERT INTO sessions VALUES('s',?)").run(workspaceId)
  return { base, data, work, projectId, workspaceId, helper: objectHelper }
}

type Fixture = {
  base: string
  work: string
  data: string
  projectId: string
  workspaceId: string
  helper: Helper
}
const phases: Phase[] = ["ready", "prepared", "detached", "published"]
const trials = phases.flatMap((phase) => [
  { victim: "helper", phase },
  { victim: "parent", phase },
])

async function interrupt(fixture: Fixture, victim: string, phase: Phase) {
  const { base, data, helper, projectId, workspaceId } = fixture
  const args = [
    "-e",
    runner,
    owner,
    base,
    helper.path,
    helper.sha256,
    projectId,
    workspaceId,
    victim,
    phase,
  ]
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
    timeout: 10000,
    env: {
      SystemDrive: process.env.SystemDrive,
      SystemRoot: process.env.SystemRoot,
      TEMP: tmpdir(),
      TMP: tmpdir(),
      TMPDIR: tmpdir(),
    },
  })
  const closed = once(child, "close")
  const { stdout, stderr } = child
  if (!stdout || !stderr) throw new Error("시험 프로세스의 출력 파이프를 열 수 없습니다.")
  let errors = ""
  stderr.on("data", (chunk) => {
    errors += chunk
  })
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]()
  async function read() {
    const line = await lines.next()
    if (line.done) throw new Error(`장벽 도착 전 종료: ${errors}`)
    return line.value
  }
  try {
    const { text, reviewId, planId } = JSON.parse(await read())
    expect(text).toBeTruthy()
    const bytes = Buffer.from(text)
    const sha256 = hash("sha256", bytes)
    const { commits, responses, row } = JSON.parse(await read())
    const count = phases.indexOf(phase) + 1
    expect(commits).toEqual(["pending", ...phases.slice(0, count)])
    const identity = row.stagedIdentity
    expect(identity).toMatch(/^\d+:\d+$/)
    const replies = [`READY ${identity}`, "PREPARED", "DETACHED", `PUBLISHED ${identity}`]
    expect(responses).toBe(`${replies.slice(0, count).join("\n")}\n`)
    expect(JSON.parse(row.intent)).toEqual({ kind: "rule-create", reviewId, planId, sha256 })
    using reader = new DatabaseSync(join(data, "desktop.sqlite"), { readOnly: true })
    expect(reader.prepare("SELECT * FROM mutations").all()).toEqual([row])
    if (victim === "parent") {
      expect(await read()).toBe("held")
      expect(child.kill()).toBe(true)
      expect(await read()).toBe("helper-closed")
      expect(await closed).toEqual([null, "SIGTERM"])
    } else {
      child.send("kill")
      expect(JSON.parse(await read())).toEqual([null, "SIGTERM"])
      expect(await read()).toBe("uncertain")
      expect(await closed).toEqual([0, null])
    }
    expect((await lines.next()).done).toBe(true)
    return { bytes, sha256, row }
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
  }
}

function reopen(
  { data, work, projectId, workspaceId, helper }: Fixture,
  defer: Defer,
): WorkspaceContext {
  const root = inspectRoot(work)
  const db = openDatabase(data)
  defer(() => {
    if (db.isOpen) db.close()
  })
  return {
    db,
    root,
    repository: root,
    projectId,
    workspaceId,
    helper,
    sessionId: null,
    generation: randomUUID(),
    objects: new Objects(data, helper),
    assertAccess() {
      expect(db.isOpen).toBe(true)
    },
  }
}

async function checkLocked(ctx: WorkspaceContext, bytes: Buffer) {
  const { projectId, workspaceId } = ctx
  const target = { projectId, workspaceId }
  const preview = new RulePreview(
    () => ctx,
    () => "ko",
  )
  const { reviewId } = await preview.inspect(target)
  const { planId } = await preview.compare({ ...target, reviewId, keys: ["tdd"] })
  const result = await preview.create(
    { ...target, reviewId, planId, document: "AGENTS.md" },
    async (_ctx, _document, text) => {
      expect(Buffer.from(text)).toEqual(bytes)
    },
    ctx.assertAccess,
  )
  expect(result.status).toBe("uncertain")
}

describe.runIf(process.platform === "win32" && process.arch === "x64")("R12-AC9·10", () => {
  for (const { victim, phase } of trials) {
    testMutation(`규칙 최초 생성 ${victim} 강제 종료 · ${phase}`, 15_000, async (signal, defer) => {
      const time = failurePhases("prepare", signal)
      onTestFailed(time.report)
      using observation = new DisposableStack()
      observation.defer(time.finish)
      const fixture = setup(defer)
      const { work, data, workspaceId } = fixture
      time.next("publish")
      const { bytes, sha256, row } = await interrupt(fixture, victim, phase)
      time.next("verify-backup")
      const { id, stagedIdentity, stagedName, preRef, expectedRef, indexRef: index } = row
      const blocked = phase === "ready"
      const applied = phase === "published"
      const state = blocked ? "conflict" : applied ? "after" : "before"
      const name = "AGENTS.md"
      const revision = { sha256, size: bytes.length }
      const ctx = reopen(fixture, defer)
      expect(row).toMatchObject({
        workspaceId,
        sessionId: null,
        kind: "editor-save",
        generation: "creating",
        relativePath: name,
        rootIdentity: ctx.root.identity,
        parentIdentity: ctx.root.identity,
        stagedName: `.omp-desktop-${id}.stage`,
        detachedName: `.omp-desktop-${id}.held`,
        observedRef: null,
        state: phase,
      })
      expect(await readRef(ctx, preRef, fileRef)).toEqual({ exists: false })
      expect(await readRef(ctx, expectedRef, expected)).toEqual({ exists: true, ...revision })
      expect(await readRef(ctx, index, indexRef)).toMatchObject({
        git: true,
        index: { exists: false },
        entries: [],
      })
      const cas = join(data, "checkpoint-objects")
      const keys = [sha256, preRef, expectedRef, index]
      function verify(connection: WorkspaceContext, confirmed: boolean) {
        const remaining = blocked || !confirmed
        const leaf = applied ? name : remaining ? stagedName : null
        expect(readdirSync(work).sort()).toEqual(leaf ? [".git", leaf].sort() : [".git"])
        if (leaf) {
          const file = join(work, leaf)
          const stat = lstatSync(file, { bigint: true })
          expect(`${stat.dev}:${stat.ino}`).toBe(stagedIdentity)
          expect(readFileSync(file)).toEqual(blocked ? Buffer.alloc(0) : bytes)
        }
        expect(readdirSync(join(data, "checkpoint-staging"))).toEqual([])
        expect(readdirSync(cas).sort()).toEqual([...keys].sort())
        for (const key of keys) expect(hash("sha256", readFileSync(join(cas, key)))).toBe(key)
        expect(readFileSync(join(cas, sha256))).toEqual(bytes)
        return connection.db.prepare("SELECT * FROM mutations").all()
      }
      expect(verify(ctx, false)).toEqual([row])
      time.next("lookup")
      const { view, pending } = await recoveryList(ctx)
      expect(view).toEqual({
        items: [],
        interruptions: [
          {
            id,
            path: name,
            state,
            before: null,
            expected: revision,
            current: applied ? revision : null,
            unknownResidue: blocked,
          },
        ],
      })
      const seen = pending.get(id)
      if (!seen) throw new Error("작업 위치의 미결 기록 누락")
      expect(seen.stage).toBe(blocked ? "unknown" : applied ? "none" : "owned")
      expect(seen.held).toBe("none")
      await expect(inspectInterruption({ ...ctx, sessionId: "s" }, id)).rejects.toThrow("stale")
      expect(verify(ctx, false)).toEqual([row])
      time.next("acknowledge")
      if (blocked) {
        await expect(acknowledge(ctx, seen)).rejects.toThrow("conflict")
        await checkLocked(ctx, bytes)
      } else {
        await acknowledge(ctx, seen)
      }
      await expect(acknowledge(ctx, seen)).rejects.toThrow("stale")
      time.next("verify-original")
      const final = ctx.db.prepare("SELECT * FROM mutations").get()
      if (blocked) expect(final).toEqual(row)
      else {
        const observedRef = final?.observedRef
        if (typeof observedRef !== "string") throw new Error("확인된 결과 누락")
        expect(await readRef(ctx, observedRef, fileRef)).toEqual(seen.current)
        if (applied) keys.push(observedRef)
        else expect(observedRef).toBe(preRef)
        expect(final).toEqual({ ...row, state: applied ? "completed" : "cancelled", observedRef })
      }
      expect(verify(ctx, true)).toEqual([final])
      ctx.db.close()
      time.next("lookup")
      const again = reopen(fixture, defer)
      const reopened = await recoveryList(again)
      expect(reopened.view).toEqual(blocked ? view : { items: [], interruptions: [] })
      expect(reopened.pending.size).toBe(blocked ? 1 : 0)
      expect(verify(again, true)).toEqual([final])
    })
  }
})
