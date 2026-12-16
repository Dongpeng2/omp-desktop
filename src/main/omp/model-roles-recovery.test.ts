import { spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { beforeAll, expect, onTestFinished, test, vi } from "vitest"
import { inspectRoot, within } from "../paths"
import { type mutate, startHelper } from "../protection/mutation"
import {
  type Defer,
  mutationWork,
  objectHelper,
  testMutation,
} from "../protection/object-helper.fixture"
import type { Runtime } from "../runtime"
import { accepted, original, reopen, stamp, trial } from "./model-roles-recovery.fixture"
import { Rpc } from "./rpc"

function sandbox(defer: Defer = onTestFinished) {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-intent-"))
  const root = inspectRoot(base)
  defer(() => {
    expect(inspectRoot(base)).toStrictEqual(root)
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })
  return root
}

function setup(scope: "global" | "project" = "project", defer: Defer = onTestFinished) {
  const fixture = trial(sandbox(defer).displayPath, scope, objectHelper)
  defer(() => {
    if (fixture.db.isOpen) fixture.db.close()
  })
  return fixture
}

function hasLedger(database: string) {
  using db = new DatabaseSync(database, { readOnly: true })
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='roleIntents'").get()
}

test("R11-AC5 Runtime 독점 중에는 동결과 원장 생성을 시작하지 않는다", async () => {
  const { runtime, interrupt, database, parent, target, previous, flushes } = setup()
  await runtime.exclusive(async () => {
    await expect(interrupt("ready")).rejects.toMatchObject({ code: "busy" })
    expect(runtime.active).toBe(true)
  })
  expect(flushes).toEqual([])
  expect(hasLedger(database)).toBe(false)
  expect(stamp(target)).toStrictEqual(previous)
  expect(readdirSync(parent)).toStrictEqual(["config.yml"])
})

test("R11-AC5 동결한 채 원장부터 게시본 재조회까지 Runtime을 독점하고 해제한다", async () => {
  const fixture = setup()
  const { runtime, win, interrupt, flushes, target, other, db } = fixture
  const phases: string[] = []
  const result = await interrupt(undefined, false, async (phase) => {
    expect(win.isEnabled()).toBe(false)
    expect(runtime.active).toBe(true)
    await expect(runtime.exclusive(async () => phase)).rejects.toMatchObject({ code: "busy" })
    phases.push(phase)
  })
  expect(phases).toStrictEqual(["ready", "prepared", "detached", "published"])
  expect(result).toMatchObject({
    global: { plan: { provider: "local", id: "alpha" } },
    project: { plan: { provider: "local", id: "beta" } },
  })
  expect(readFileSync(target)).toStrictEqual(accepted)
  expect(readFileSync(other)).toStrictEqual(original)
  expect(reopen(fixture)).toBe("accepted")
  expect(db.prepare("SELECT done, verifiedHash FROM roleIntents").get()).toEqual({
    done: 1,
    verifiedHash: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  expect(fixture.access()).toStrictEqual({
    write: true,
    session: true,
    observe: true,
    display: true,
  })
  expect(reserveAgain(db).changes).toBe(1)
  expect(flushes).toStrictEqual([false, true])
  expect(win.isEnabled()).toBe(true)
  expect(runtime.active).toBe(false)
})

test("R11-AC5 동결할 때 만료된 초안 영수증은 쓰지 않고 잠금을 푼다", async () => {
  const { index, key, runtime, win, interrupt, flushes, database, target, previous, parent } =
    setup()
  index.saveDraft(key, 0, "다른 입력")
  await expect(interrupt("ready")).rejects.toMatchObject({ code: "busy" })
  expect(index.draft(key)).toEqual({ revision: 1, body: "다른 입력" })
  expect(hasLedger(database)).toBe(false)
  expect(stamp(target)).toStrictEqual(previous)
  expect(readdirSync(parent)).toStrictEqual(["config.yml"])
  expect(flushes).toStrictEqual([false, true])
  expect(win.isEnabled()).toBe(true)
  expect(runtime.active).toBe(false)
})

function reserveAgain(db: DatabaseSync, parent?: string) {
  const row = db.prepare("SELECT * FROM roleIntents LIMIT 1").get()
  if (typeof row?.project !== "string") throw new Error("시험 원장 누락")
  const fields = Object.keys(row)
  return db.prepare(`INSERT INTO roleIntents VALUES (${fields.map((name) => `:${name}`)})`).run({
    ...row,
    id: randomUUID(),
    role: "smol",
    phase: "pending",
    project: parent ?? row.project,
    stagedId: null,
    completion: null,
    done: 0,
    verifiedHash: null,
  })
}

const blocked = { write: false, session: false, observe: false, display: false }

test("R11-AC5 정상 완료 커밋 실패는 DONE과 재확인 근거를 남기지 않는다", async () => {
  const fixture = setup()
  const { db } = fixture
  await expect(
    fixture.interrupt(undefined, false, (phase) => {
      if (phase === "published")
        db.exec(`CREATE TRIGGER failCompletion AFTER UPDATE OF completion ON roleIntents
          BEGIN SELECT RAISE(ABORT,'중단'); END`)
    }),
  ).rejects.toThrow("중단")
  expect(db.prepare("SELECT completion, done, verifiedHash FROM roleIntents").get()).toEqual({
    completion: null,
    done: 0,
    verifiedHash: null,
  })
  expect(reopen(fixture)).toBe("published-match")
  expect(fixture.access()).toStrictEqual(blocked)
})

test.each(["missing", "duplicate"] as const)(
  "R11-AC5 원장 %s 상태에서 주인 없는 준비본을 그대로 보존한다",
  async (condition) => {
    const fixture = setup()
    const { db, database, target, stage, other } = fixture
    await expect(fixture.interrupt("prepared")).rejects.toMatchObject({ code: "cancelled" })
    if (condition === "missing") db.exec("DELETE FROM roleIntents")
    else {
      db.exec("DROP INDEX reservedRoleTarget")
      reserveAgain(db)
    }
    const files = [database, target, stage, other]
    const before = files.map(stamp)
    expect(reopen(fixture)).toBe("review")
    expect(fixture.access()).toStrictEqual(blocked)
    expect(files.map(stamp)).toStrictEqual(before)
  },
)

test("R11-AC5 원본 보존 완료는 게시 일치와 달리 예약을 해제하지 않는다", async () => {
  const fixture = setup()
  await expect(fixture.interrupt("published")).rejects.toMatchObject({ code: "cancelled" })
  const { db } = fixture
  db.prepare("UPDATE roleIntents SET completion='held-kept', done=1, verifiedHash=?").run(
    hash("sha256", "새 지문"),
  )
  expect(reopen(fixture)).toBe("held-kept")
  expect(fixture.access()).toStrictEqual(blocked)
  expect(() => reserveAgain(db)).toThrow(/UNIQUE/)
  expect(stamp(fixture.held)).toStrictEqual(fixture.previous)
})

test("R11-AC5 신뢰를 잃어도 다른 역할과 새 프로젝트는 같은 부모를 예약하지 못한다", async () => {
  const fixture = setup()
  const { db, key } = fixture
  await expect(fixture.interrupt("pending")).rejects.toMatchObject({ code: "cancelled" })
  db.exec("UPDATE projects SET trustedIdentity=NULL")
  expect(fixture.access(randomUUID())).toStrictEqual(blocked)
  expect(fixture.access(key.projectId, "1:2")).toStrictEqual(blocked)
  expect(() => reserveAgain(db)).toThrow(/UNIQUE/)
  expect(fixture.access(randomUUID(), "1:2")).toStrictEqual({
    write: true,
    session: true,
    observe: true,
    display: true,
  })
  expect(reserveAgain(db, "1:2").changes).toBe(1)
})

test("R11-AC5 원장 제약은 잘못된 범위, 영수증, 완료 근거와 참조를 거부한다", async () => {
  const fixture = setup()
  await expect(fixture.interrupt("ready")).rejects.toMatchObject({ code: "cancelled" })
  const { db } = fixture
  for (const change of [
    "scope='global'",
    "id='invalid'",
    "generation='invalid'",
    "phase='done'",
    "phase='pending'",
    "role='other'",
    "projectRevision=0",
    "stagedId=NULL",
    "stagedId=originalId",
    "project='invalid'",
    "modelsHash='invalid'",
    "acceptedHash='invalid'",
    "completion='accepted'",
    "completion='held-kept', done=1, verifiedHash=modelsHash",
    "phase='published', completion='accepted', done=1",
    "phase='published', completion='accepted', done=1, verifiedHash=profileHash",
    "phase='published', completion='accepted', verifiedHash=modelsHash",
    "projectId='missing'",
    "workspaceId='missing'",
    "sessionId='missing'",
  ])
    expect(() => db.exec(`UPDATE roleIntents SET ${change}`), change).toThrow(/constraint/i)
  db.exec("DELETE FROM sessionIndex")
  expect(() => db.exec("DELETE FROM sessions")).toThrow(/FOREIGN KEY/)
  expect(reopen(fixture)).toBe("empty-stage")
})

test("R11-AC5 완료 근거가 손상된 행은 파일이 일치해도 차단한다", async () => {
  const fixture = setup()
  await expect(fixture.interrupt("done")).rejects.toMatchObject({ code: "cancelled" })
  fixture.db.exec(`PRAGMA ignore_check_constraints=ON;
    UPDATE roleIntents SET completion='accepted'`)
  expect(reopen(fixture)).toBe("review")
  expect(fixture.access().session).toBe(false)
})

const interruptions = [
  ["pending", "original"],
  ["ready", "empty-stage"],
  ["prepared", "prepared"],
  ["detached", "detached"],
  ["published", "published-held"],
  ["done", "published-match"],
] as const

const crashCases = [
  ...interruptions.map(([stop, state]) => [stop, state, "project"] as const),
  ["detached", "detached", "global"] as const,
  ["done", "published-match", "global"] as const,
]

test.each(crashCases)(
  "R11-AC5 %s에서 중단하고 새 연결로 실제 파일 정체와 내용을 판별한다: %s (%s)",
  async (stop, state, scope) => {
    const fixture = setup(scope)
    const { target, other, stage, held, interrupt, previous } = fixture
    await expect(interrupt(stop)).rejects.toMatchObject({ code: "cancelled" })
    const paths = [fixture.database, target, other, stage, held]
    const before = paths.map(stamp)
    expect(reopen(fixture)).toBe(state)
    expect(fixture.access()).toStrictEqual(blocked)
    expect(paths.map(stamp)).toStrictEqual(before)
    if (stop === "detached" || stop === "published") expect(stamp(held)).toStrictEqual(previous)
    else expect(stamp(held)).toBeNull()
    if (stop === "detached") expect(stamp(target)).toBeNull()
    else if (stop === "published" || stop === "done")
      expect(readFileSync(target)).toStrictEqual(accepted)
    else expect(stamp(target)).toStrictEqual(previous)
    if (stop === "ready") expect(readFileSync(stage)).toStrictEqual(Buffer.alloc(0))
    else if (stop === "prepared" || stop === "detached")
      expect(readFileSync(stage)).toStrictEqual(accepted)
    else expect(stamp(stage)).toBeNull()
  },
)

const childFile = fileURLToPath(new URL("./model-roles-recovery.child.mjs", import.meta.url))
let moduleProof: string

// Vite 준비는 한 번만 한다. 자식마다 새 모듈 그래프와 DB를 열고 4초 기한을 지킨다.
beforeAll(async () => {
  const { build } = await import("vite")
  const result = await build({
    configFile: false,
    envFile: false,
    logLevel: "error",
    build: {
      ssr: fileURLToPath(new URL("./model-roles-recovery.fixture.ts", import.meta.url)),
      target: "node24",
      minify: false,
      write: false,
    },
  })
  if (!("output" in result)) throw new Error("복구 시험 모듈을 준비하지 못했습니다.")
  const [chunk, extra] = result.output
  if (
    chunk?.type !== "chunk" ||
    extra ||
    [...chunk.imports, ...chunk.dynamicImports].some((id) => id.startsWith(".") || isAbsolute(id))
  )
    throw new Error("독립된 복구 시험 모듈이 아닙니다.")
  const path = join(dirname(dirname(objectHelper.path)), "recovery.mjs")
  const fd = openSync(path, "wx")
  try {
    writeFileSync(fd, chunk.code)
    const { dev, ino, size } = fstatSync(fd, { bigint: true })
    moduleProof = `${dev}:${ino}:${size}:${hash("sha256", chunk.code)}`
  } finally {
    closeSync(fd)
  }
}, 30_000)

async function runChild(
  base: string,
  identity: string,
  phase: string,
  scope: string,
  deadline?: number,
) {
  const helper = basename(dirname(dirname(objectHelper.path)))
  const home = join(base, "합성 홈")
  const args = [childFile, identity, phase, helper, objectHelper.sha256, scope, moduleProof]
  const options = {
    cwd: base,
    env: {
      SystemDrive: process.env.SystemDrive,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      HOMEDRIVE: "",
      HOMEPATH: "",
      TEMP: base,
      TMP: base,
    },
    windowsHide: true,
    timeout: 4000,
  }
  if (deadline !== undefined && performance.now() >= deadline) throw new Error("판정 기한 초과")
  const started = performance.now()
  const child = spawn(process.execPath, args, options)
  const closed = once(child, "close")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let error = false
  child.stderr.on("data", () => {
    error = true
  })
  try {
    const line = await lines.next()
    if (line.done) {
      const [code, signal] = await closed
      const cause = child.killed ? "기한 초과" : code || signal ? "비정상 종료" : "응답 없음"
      throw new Error(
        `역할 복구 ${phase}: ${cause} (${Math.round(performance.now() - started)}ms, code=${code}, signal=${signal}, stderr=${error})`,
      )
    }
    if (phase !== "reopen") {
      expect(line.value).toBe(phase)
      expect(child.kill("SIGKILL")).toBe(true)
    }
    expect(await closed).toStrictEqual(phase === "reopen" ? [0, null] : [null, "SIGKILL"])
    expect((await lines.next()).done).toBe(true)
    expect(error).toBe(false)
    return line.value
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
  }
}

for (const [phase, state, scope] of [...crashCases, ["pending", "review", "project"] as const]) {
  testMutation(
    `R11-AC5 ${phase}에서 저장 프로세스를 강제 종료하고 별도 프로세스에서 ${state} 판정만 한다 (${scope})`,
    undefined,
    async (_, defer) => {
      const { displayPath: base, identity } = sandbox(defer)
      await runChild(base, identity, phase, scope)
      const global = within(base, "합성 홈/.omp/agent")
      const project = within(base, "합성 작업/.omp")
      if (state === "review") writeFileSync(within(global, "config.yml"), "다른 작성자")
      function files() {
        const paths = [within(base, scope === "global" ? "intent.sqlite" : "desktop.sqlite")]
        for (const dir of [global, project])
          for (const file of readdirSync(dir)) paths.push(within(dir, file))
        return paths.map((path) => [path, stamp(path)])
      }
      const before = files()
      expect(await runChild(base, identity, "reopen", scope)).toBe(state)
      expect(files()).toStrictEqual(before)
    },
  )
}

const interruptionMs = 10_000
for (const [stop, last] of [
  ["ready", "pending"],
  ["prepared", "ready"],
  ["detached", "prepared"],
  ["published", "detached"],
] as const) {
  test(
    `R11-AC5 ${stop} 보고 뒤 도우미 자체를 강제 종료하면 ${last} 원장과 실물을 보존한다`,
    { timeout: interruptionMs },
    ({ signal }) =>
      mutationWork(async (defer) => {
        const deadline = performance.now() + interruptionMs
        function checkTime() {
          signal.throwIfAborted()
          // 동기 원장 기록 직후에는 만료된 타이머보다 다음 승인이 먼저 실행될 수 있다.
          if (performance.now() >= deadline) throw new Error("도우미 중단 시험 기한 초과")
        }
        const fixture = setup("project", defer)
        const { database, db, stage, held, target, other, previous, parent, id } = fixture
        const sibling = stamp(other)
        const root = inspectRoot(dirname(database))
        let stagedId = ""
        let exit: unknown
        let failed = false
        const write: typeof mutate = async (helper, request, advance) => {
          const { root, relativePath, rootIdentity, parentIdentity, next } = request
          if (!next) throw new Error("게시할 설정 누락")
          const command = [
            "M1",
            "write",
            id,
            Buffer.from(root).toString("base64"),
            Buffer.from(relativePath).toString("base64"),
            rootIdentity,
            parentIdentity,
            previous.identity,
            previous.sha256,
            next.sha256,
            next.bytes.length,
          ]
          checkTime()
          const { child, verifyStarted } = startHelper(helper, parentIdentity, deadline)
          const closed = new Promise<void>((resolve) => {
            child.once("close", (code, reason) => {
              exit = [code, reason]
              resolve()
            })
          })
          const terminate = () => {
            if (child.pid && child.exitCode === null && !child.signalCode) child.kill()
          }
          const fail = () => {
            failed = true
            terminate()
          }
          child.on("error", fail)
          child.stdin.on("error", fail)
          signal.addEventListener("abort", terminate)
          try {
            const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
            verifyStarted()
            checkTime()
            child.stdin.write(`${command.join(" ")}\n`)
            for (const phase of ["ready", "prepared", "detached", "published"] as const) {
              const { value, done } = await lines.next()
              checkTime()
              if (done) throw new Error(`${phase} 보고 전 종료`)
              if (phase === "ready") {
                expect(value).toMatch(/^READY \d+:[1-9]\d*$/)
                stagedId = value.slice("READY ".length)
                expect(stagedId).not.toBe(previous.identity)
              }
              const file = phase === "ready" || phase === "published"
              expect(value).toBe(phase.toUpperCase() + (file ? ` ${stagedId}` : ""))
              if (phase === stop) {
                expect(child.kill()).toBe(true)
                await closed
                expect((await lines.next()).done).toBe(true)
              }
              // 종료 지점에서는 기존 영수증 직전 중단 경로가 기록과 다음 승인을 모두 막는다.
              checkTime()
              await advance(phase, file ? stagedId : undefined)
              checkTime()
              if (phase === "ready") {
                child.stdin.write("DATA\n")
                checkTime()
                child.stdin.write(next.bytes)
              } else child.stdin.write("GO\n")
            }
          } finally {
            signal.removeEventListener("abort", terminate)
            terminate()
            await closed
          }
        }
        await expect(fixture.interrupt(stop, true, undefined, write)).rejects.toMatchObject({
          code: "cancelled",
        })
        checkTime()
        expect(failed).toBe(false)
        expect(exit).toStrictEqual([null, "SIGTERM"])
        expect(db.prepare("SELECT * FROM roleIntents").all()).toEqual([
          expect.objectContaining({
            id,
            phase: last,
            stagedId: stop === "ready" ? null : stagedId,
            completion: null,
            done: 0,
            verifiedHash: null,
          }),
        ])
        const staged = {
          identity: stagedId,
          sha256: hash("sha256", stop === "ready" ? "" : accepted),
        }
        const detached = stop === "detached" || stop === "published"
        expect(stamp(held)).toStrictEqual(detached ? previous : null)
        expect(stamp(target)).toStrictEqual(
          stop === "published" ? staged : detached ? null : previous,
        )
        expect(stamp(stage)).toStrictEqual(stop === "published" ? null : staged)
        expect(stamp(other)).toStrictEqual(sibling)
        db.close()
        const paths = [database, target, stage, held, other]
        const before = paths.map(stamp)
        checkTime()
        expect(await runChild(root.displayPath, root.identity, "reopen", "project", deadline)).toBe(
          "review",
        )
        checkTime()
        expect(fixture.access()).toStrictEqual(blocked)
        expect(paths.map(stamp)).toStrictEqual(before)
        expect(readdirSync(parent).sort()).toStrictEqual(
          [target, stage, held]
            .filter(existsSync)
            .map((path) => basename(path))
            .sort(),
        )
        expect(readdirSync(dirname(other))).toStrictEqual(["config.yml"])
        checkTime()
      }),
  )
}

test.each(["ready", "prepared", "detached", "published"] as const)(
  "R11-AC5 %s 영수증 직전 중단되면 원장만 믿고 파일을 정리하거나 재시도하지 않는다",
  async (phase) => {
    const fixture = setup()
    const { interrupt, database, target, other, stage, held } = fixture
    await expect(interrupt(phase, true)).rejects.toMatchObject({ code: "cancelled" })
    const paths = [database, target, stage, held, other]
    const before = paths.map(stamp)
    expect(reopen(fixture)).toBe("review")
    expect(paths.map(stamp)).toStrictEqual(before)
  },
)

test.each([
  ["detached", "target"],
  ["detached", "held"],
  ["prepared", "stage"],
  ["published", "target"],
  ["done", "other"],
] as const)(
  "R11-AC5 %s 직후 %s에 같은 바이트의 다른 파일이 오면 양쪽을 그대로 둔다",
  async (phase, name) => {
    const fixture = setup()
    const { interrupt, database, target, other, stage, held } = fixture
    await expect(interrupt(phase)).rejects.toMatchObject({ code: "cancelled" })
    const replaced = fixture[name]
    const paths = [database, target, other, stage, held]
    if (existsSync(replaced)) {
      renameSync(replaced, `${replaced}-old`)
      paths.push(`${replaced}-old`)
    }
    writeFileSync(replaced, name === "stage" || phase === "published" ? accepted : original)
    const before = paths.map(stamp)
    expect(reopen(fixture)).toBe("review")
    expect(paths.map(stamp)).toStrictEqual(before)
  },
)

test.each([
  "UPDATE projects SET trustedIdentity=NULL",
  "UPDATE projects SET retiredAt=1",
  "UPDATE projects SET revision=revision+1",
  "UPDATE workspaces SET retiredAt=1",
  "UPDATE workspaces SET identity='1:2'",
  "UPDATE workspaces SET displayPath='교체'",
])("R11-AC5 신뢰 밖이면 파일을 읽지 않고 원래 대상을 계속 막는다: %s", async (change) => {
  const fixture = setup()
  await expect(fixture.interrupt("detached")).rejects.toMatchObject({ code: "cancelled" })
  fixture.db.exec(change)
  const read = vi.fn(stamp)
  expect(reopen(fixture, read)).toBe("untrusted")
  expect(read).not.toHaveBeenCalled()
  expect(fixture.access()).toStrictEqual(blocked)
})

test("R11-AC5 다른 의도의 준비 파일까지 남으면 일치한 원본도 재확인한다", async () => {
  const fixture = setup()
  await expect(fixture.interrupt("pending")).rejects.toMatchObject({ code: "cancelled" })
  const foreign = join(fixture.parent, `.omp-desktop-${randomUUID()}.stage`)
  writeFileSync(foreign, accepted, { flag: "wx" })
  const paths = [fixture.database, fixture.target, fixture.other, foreign]
  const before = paths.map(stamp)
  expect(reopen(fixture)).toBe("review")
  expect(fixture.access()).toStrictEqual(blocked)
  expect(paths.map(stamp)).toStrictEqual(before)
})

test("R11-AC5 원장을 읽지 못하면 준비본과 원본을 남겨 재확인을 요구한다", async () => {
  const fixture = setup()
  const { interrupt, database, target, stage, other, held } = fixture
  await expect(interrupt("prepared")).rejects.toMatchObject({ code: "cancelled" })
  fixture.db.close()
  writeFileSync(database, "손상된 합성 원장")
  const paths = [database, target, stage, other, held]
  const before = paths.map(stamp)
  expect(reopen(fixture)).toBe("review")
  expect(paths.map(stamp)).toStrictEqual(before)
})

test.each(["home", "cwd"] as const)(
  "R11-AC5 %s 폴더가 교체되면 같은 설정 파일도 이전 소유 범위로 인정하지 않는다",
  async (name) => {
    const fixture = setup()
    const { interrupt, database, target, other, stage, held } = fixture
    await expect(interrupt("published")).rejects.toMatchObject({ code: "cancelled" })
    const dir = fixture[name]
    renameSync(dir, `${dir}-old`)
    mkdirSync(dir)
    renameSync(join(`${dir}-old`, ".omp"), join(dir, ".omp"))
    const paths = [database, target, other, stage, held]
    const before = paths.map(stamp)
    const read = vi.fn(stamp)
    expect(reopen(fixture, read)).toBe(name === "cwd" ? "untrusted" : "review")
    expect(read).not.toHaveBeenCalled()
    expect(paths.map(stamp)).toStrictEqual(before)
  },
)

test.each(["other", "held", "stage"] as const)(
  "R11-AC5 분리 뒤 %s의 파일 ID가 같아도 바이트가 바뀌면 원본을 자동 복원하지 않는다",
  async (name) => {
    const fixture = setup()
    const { interrupt, database, target, other, stage, held } = fixture
    await expect(interrupt("detached")).rejects.toMatchObject({ code: "cancelled" })
    const path = fixture[name]
    const identity = stamp(path)?.identity
    writeFileSync(path, "다른 작성자")
    expect(stamp(path)?.identity).toBe(identity)
    const paths = [database, target, other, stage, held]
    const before = paths.map(stamp)
    expect(reopen(fixture)).toBe("review")
    expect(paths.map(stamp)).toStrictEqual(before)
  },
)

test("R11-AC5 준비 파일의 별칭이 생기면 승인된 바이트라도 재확인이 필요하다", async () => {
  const fixture = setup()
  const { interrupt, stage, target, database, previous } = fixture
  await expect(interrupt("prepared")).rejects.toMatchObject({ code: "cancelled" })
  const alias = `${stage}-alias`
  linkSync(stage, alias)
  const before = stamp(database)
  expect(reopen(fixture)).toBe("review")
  expect(stamp(database)).toStrictEqual(before)
  expect(readFileSync(alias)).toStrictEqual(accepted)
  expect(readFileSync(stage)).toStrictEqual(accepted)
  expect(stamp(target)).toStrictEqual(previous)
})

test("R11-AC5 분리된 원본은 T10 점유 중 쓰기용으로 다시 열 수 없다", async () => {
  const fixture = setup()
  const { interrupt, held, previous } = fixture
  let denied = false
  await expect(
    interrupt("detached", false, (phase) => {
      if (phase !== "detached") return
      try {
        closeSync(openSync(held, "r+"))
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EBUSY")) throw error
        denied = true
      }
    }),
  ).rejects.toMatchObject({ code: "cancelled" })
  expect(denied).toBe(true)
  expect(stamp(held)).toStrictEqual(previous)
  expect(reopen(fixture)).toBe("detached")
})

// 설치본 대신 Node가 get_state에만 답한다. 실제 Rpc.connect와 Runtime이 PID를 추적한다.
const transport = `
const send = frame => process.stdout.write(JSON.stringify(frame) + "\\n")
send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1], maxFrameBytes: 1048576 })
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { type: command, id } = JSON.parse(line)
  if (command !== "get_state") process.exit(1)
  send({ type: "response", id, command, success: true,
    data: { sessionId: "trial", isStreaming: false, isSettled: true, dumpTools: [] } })
})
`

async function connect(
  { runtime, home }: { runtime: Runtime; home: string },
  kind: "session" | "observe",
) {
  const saved = process.env
  const env = {
    HOME: home,
    USERPROFILE: home,
    SystemDrive: saved.SystemDrive,
    SystemRoot: saved.SystemRoot,
    TEMP: home,
    TMP: home,
    HOMEDRIVE: "",
    HOMEPATH: "",
  }
  const path = join(home, "synthetic.exe")
  writeFileSync(path, "synthetic", { flag: "wx" })
  const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true })
  const identity = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`
  const exe = {
    path,
    version: "0.0.0",
    identity,
    sha256: hash("sha256", "synthetic"),
    source: "existing",
  }
  Object.assign(runtime, {
    selected: { exe, candidateId: randomUUID(), protocol: 1 },
    state: "ready",
  })
  const child = spawn(process.execPath, ["-e", transport], {
    cwd: home,
    env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
    timeout: 4000,
  })
  const closed = once(child, "close")
  const launch = vi
    .spyOn(Rpc, "start")
    .mockImplementationOnce((_exe, _dir, _mode, emit, opts) => Rpc.connect(child, emit, opts))
  const arrived = Promise.withResolvers<Rpc>()
  const finish = Promise.withResolvers<void>()
  process.env = env
  const operation =
    kind === "observe"
      ? runtime.observe(async (rpc) => {
          arrived.resolve(rpc)
          await finish.promise
        })
      : runtime
          .startSession(home, "always-ask", randomUUID(), vi.fn(), vi.fn())
          .then(async ({ rpc }) => {
            arrived.resolve(rpc)
            await finish.promise
            await runtime.finish(rpc)
          })
  operation.catch(arrived.reject)
  onTestFinished(async () => {
    process.env = saved
    launch.mockRestore()
    finish.resolve()
    try {
      await operation
      expect(await closed).toEqual([0, null])
      expect(runtime.pids).toEqual([])
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill()
      await closed
    }
  })
  const rpc = await arrived.promise
  expect(rpc.pid).toBe(child.pid)
  expect(runtime.pids).toStrictEqual([child.pid])
  return rpc
}

test.each(["session", "observe", "other"] as const)(
  "R11-AC5 의도 기록 뒤 %s 변경은 분리 승인 전에 중단한다",
  async (kind) => {
    const fixture = setup()
    const { interrupt, target, stage, held, other, previous } = fixture
    await expect(
      interrupt("published", false, async (phase) => {
        if (phase !== "prepared") return
        if (kind === "other") writeFileSync(other, "외부 변경")
        else await connect(fixture, kind)
      }),
    ).rejects.toMatchObject({ code: kind === "other" ? "conflict" : "busy" })
    expect(fixture.runtime.active).toBe(false)
    expect(fixture.flushes).toStrictEqual([false, true])
    expect(stamp(target)).toStrictEqual(previous)
    expect(stamp(held)).toBeNull()
    expect(readFileSync(stage)).toStrictEqual(accepted)
    if (kind === "other") expect(readFileSync(other, "utf8")).toBe("외부 변경")
    const read = vi.fn(stamp)
    expect(reopen(fixture, read)).toBe("review")
    if (kind !== "other") expect(read).not.toHaveBeenCalled()
  },
)

test.each(["session", "observe"] as const)(
  "R11-AC5 Desktop %s 사용 중이면 의도 저장과 파일 준비를 시작하지 않는다",
  async (kind) => {
    const fixture = setup()
    const { database, target, interrupt, runtime, parent, previous } = fixture
    const rpc = await connect(fixture, kind)
    const release = vi.spyOn(runtime, "release")
    await expect(interrupt("ready")).rejects.toMatchObject({ code: "busy" })
    expect(release).toHaveBeenCalledOnce()
    expect(runtime.active).toBe(false)
    expect(fixture.flushes).toStrictEqual([false, true])
    expect(runtime.pids).toStrictEqual([rpc.pid])
    expect(await rpc.request("get_state")).toMatchObject({ sessionId: "trial" })
    expect(hasLedger(database)).toBe(false)
    expect(stamp(target)).toStrictEqual(previous)
    expect(readdirSync(parent)).toStrictEqual(["config.yml"])
  },
)

test("R11-AC5 원본 쓰기 핸들이 열려 있으면 분리 단계에 도달하지 못한다", async () => {
  const fixture = setup()
  const { target, previous, interrupt, parent } = fixture
  const fd = openSync(target, "r+")
  try {
    await expect(interrupt("detached")).rejects.toMatchObject({ code: "conflict" })
  } finally {
    closeSync(fd)
  }
  expect(reopen(fixture)).toBe("original")
  expect(stamp(target)).toStrictEqual(previous)
  expect(readdirSync(parent)).toStrictEqual(["config.yml"])
})

testMutation(
  "R11-AC5 첫 준비 단계가 중단돼도 재시작한 원장에 범위·원본·승인본과 준비 파일 정체가 남는다",
  10_000,
  async (_, defer) => {
    const fixture = setup("project", defer)
    const { database, target, other, stage, held, interrupt, previous, id, home, cwd } = fixture
    await expect(interrupt("ready")).rejects.toMatchObject({ code: "cancelled" })
    const db = new DatabaseSync(database, { readOnly: true })
    try {
      expect(db.prepare("SELECT * FROM roleIntents").get()).toEqual({
        id,
        createdAt: expect.any(Number),
        scope: "project",
        role: "plan",
        phase: "ready",
        ...fixture.key,
        projectRevision: 1,
        trustedIdentity: inspectRoot(cwd).identity,
        profileHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        modelsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        completion: null,
        done: 0,
        verifiedHash: null,
        home: inspectRoot(home).identity,
        cwd: inspectRoot(cwd).identity,
        agent: inspectRoot(join(home, ".omp", "agent")).identity,
        project: inspectRoot(join(cwd, ".omp")).identity,
        originalId: previous.identity,
        originalHash: hash("sha256", original),
        acceptedHash: hash("sha256", accepted),
        otherId: stamp(other)?.identity,
        otherHash: hash("sha256", original),
        stagedId: stamp(stage)?.identity,
      })
    } finally {
      db.close()
    }
    expect(stamp(target)).toStrictEqual(previous)
    expect(stamp(held)).toBeNull()
    expect(readFileSync(stage)).toStrictEqual(Buffer.alloc(0))
  },
)
