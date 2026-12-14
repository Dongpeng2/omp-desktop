import { hash, randomUUID } from "node:crypto"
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
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, onTestFinished, test } from "vitest"
import { z } from "zod"
import { DesktopError } from "../ipc"
import { inspectRoot, within } from "../paths"
import { mutate, type Phase } from "../protection/mutation"
import { objectHelper } from "../protection/object-helper.fixture"
import { modelRoleCandidate, readRecordedRoles } from "./model-roles"
import { readProfile } from "./profile"

const original = Buffer.from("modelRoles:\n  plan: local/alpha\n")
const accepted = Buffer.from("modelRoles:\n  plan: local/beta\n")
const models = [
  { provider: "local", id: "alpha", name: "기존", reasoning: false },
  { provider: "local", id: "beta", name: "선택", reasoning: false },
]

function stamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || stat.size > 1024n * 1024n)
    throw new DesktopError("denied")
  const fd = openSync(path, "r")
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new DesktopError("conflict")
    const sha256 = hash("sha256", readFileSync(fd))
    const after = lstatSync(path, { bigint: true })
    if (
      stat.dev !== after.dev ||
      stat.ino !== after.ino ||
      stat.ctimeNs !== after.ctimeNs ||
      stat.mtimeNs !== after.mtimeNs ||
      stat.nlink !== after.nlink
    )
      throw new DesktopError("conflict")
    return { identity: `${stat.dev}:${stat.ino}`, sha256 }
  } finally {
    closeSync(fd)
  }
}

function required(path: string) {
  const value = stamp(path)
  if (!value) throw new DesktopError("unsupported")
  return value
}

function setup(scope: "global" | "project" = "project") {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-intent-"))
  onTestFinished(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(base, "합성 홈")
  const cwd = join(base, "합성 작업")
  const env = { HOME: home, USERPROFILE: home }
  const global = join(home, ".omp", "agent")
  const project = join(cwd, ".omp")
  for (const dir of [global, project]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "config.yml"), original)
  }
  const database = join(base, "intent.sqlite")
  const root = scope === "global" ? home : cwd
  const parent = scope === "global" ? global : project
  const target = join(parent, "config.yml")
  const other = join(scope === "global" ? project : global, "config.yml")
  const id = randomUUID()
  const stage = join(parent, `.omp-desktop-${id}.stage`)
  const held = join(parent, `.omp-desktop-${id}.held`)
  const previous = required(target)
  const sibling = required(other)
  const { fingerprint } = readProfile(cwd, env)
  const bytes = modelRoleCandidate(
    {
      global: { configYml: readFileSync(join(global, "config.yml")) },
      project: { configYml: readFileSync(join(project, "config.yml")) },
    },
    scope,
    "plan",
    { provider: "local", id: "beta" },
    models,
  )
  const request = {
    kind: "write" as const,
    id,
    root,
    rootIdentity: inspectRoot(root).identity,
    parentIdentity: inspectRoot(parent).identity,
    relativePath: scope === "global" ? ".omp/agent/config.yml" : ".omp/config.yml",
    previous,
    next: { bytes, sha256: hash("sha256", bytes) },
  }
  const desktop = { session: false, observe: false }
  const owners = [home, cwd, global, project].map(inspectRoot)
  function checkAccess() {
    if (desktop.session || desktop.observe) throw new DesktopError("busy")
    for (const owner of owners) {
      const current = inspectRoot(owner.displayPath)
      if (current.identity !== owner.identity || current.displayPath !== owner.displayPath)
        throw new DesktopError("conflict")
    }
    const actual = stamp(other)
    if (!actual || actual.identity !== sibling.identity || actual.sha256 !== sibling.sha256)
      throw new DesktopError("conflict")
  }
  async function interrupt(
    stop: Phase | "pending" | "done",
    beforeRecord = false,
    during?: (phase: Phase) => void,
  ) {
    readRecordedRoles(cwd, fingerprint, models, env)
    checkAccess()
    const db = new DatabaseSync(database)
    try {
      db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE intent (
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, phase TEXT NOT NULL,
          home TEXT NOT NULL, cwd TEXT NOT NULL, agent TEXT NOT NULL, project TEXT NOT NULL,
          originalId TEXT NOT NULL, originalHash TEXT NOT NULL, acceptedHash TEXT NOT NULL,
          otherId TEXT NOT NULL, otherHash TEXT NOT NULL, stagedId TEXT
        ) STRICT`)
      db.prepare("INSERT INTO intent VALUES (?,?,'pending',?,?,?,?,?,?,?,?,?,NULL)").run(
        id,
        scope,
        ...owners.map((owner) => owner.identity),
        previous.identity,
        previous.sha256,
        request.next.sha256,
        sibling.identity,
        sibling.sha256,
      )
      const record = db.prepare(
        "UPDATE intent SET phase=?, stagedId=coalesce(stagedId,?) WHERE id=?",
      )
      if (stop === "pending") throw new DesktopError("cancelled")
      await mutate(objectHelper, request, async (phase, identity) => {
        during?.(phase)
        if (phase === stop && beforeRecord) throw new DesktopError("cancelled")
        checkAccess()
        if (record.run(phase, identity ?? null, id).changes !== 1)
          throw new DesktopError("conflict")
        if (phase === stop) throw new DesktopError("cancelled")
      })
      // 도우미의 DONE 이후 최종 영수증을 남기기 직전에 종료한다.
      if (stop === "done") throw new DesktopError("cancelled")
    } finally {
      db.close()
    }
  }
  return {
    database,
    target,
    other,
    stage,
    held,
    interrupt,
    previous,
    id,
    home,
    cwd,
    desktop,
    parent,
  }
}

function reopen({ database, home, cwd }: { database: string; home: string; cwd: string }) {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    const row = db.prepare("SELECT * FROM intent").get()
    if (!row || !z.uuid().safeParse(row.id).success) return "review"
    if (row.scope !== "global" && row.scope !== "project") return "review"
    if (inspectRoot(home).identity !== row.home || inspectRoot(cwd).identity !== row.cwd)
      return "review"
    const agent = within(home, ".omp/agent")
    const project = within(cwd, ".omp")
    if (inspectRoot(agent).identity !== row.agent || inspectRoot(project).identity !== row.project)
      return "review"
    const parent = row.scope === "global" ? agent : project
    const other = stamp(join(row.scope === "global" ? project : agent, "config.yml"))
    if (!other || other.identity !== row.otherId || other.sha256 !== row.otherHash) return "review"
    const target = stamp(join(parent, "config.yml"))
    const stage = stamp(join(parent, `.omp-desktop-${row.id}.stage`))
    const held = stamp(join(parent, `.omp-desktop-${row.id}.held`))
    if (
      target &&
      target.identity === row.originalId &&
      target.sha256 === row.originalHash &&
      !held
    ) {
      if (row.phase === "pending" && !stage) return "original"
      if (!stage || stage.identity !== row.stagedId) return "review"
      if (row.phase === "ready" && stage.sha256 === hash("sha256", "")) return "empty-stage"
      if (row.phase === "prepared" && stage.sha256 === row.acceptedHash) return "prepared"
    }
    const originalHeld =
      held && held.identity === row.originalId && held.sha256 === row.originalHash
    if (
      row.phase === "detached" &&
      originalHeld &&
      !target &&
      stage &&
      stage.identity === row.stagedId &&
      stage.sha256 === row.acceptedHash
    )
      return "detached"
    if (
      row.phase === "published" &&
      !stage &&
      target &&
      target.identity === row.stagedId &&
      target.sha256 === row.acceptedHash
    ) {
      if (originalHeld) return "published-held"
      if (!held) return "accepted"
    }
    return "review"
  } catch (error) {
    if (error instanceof DesktopError) return "review"
    throw error
  } finally {
    db.close()
  }
}

test.each([
  ["pending", "original"],
  ["ready", "empty-stage"],
  ["prepared", "prepared"],
  ["detached", "detached"],
  ["published", "published-held"],
  ["done", "accepted"],
] as const)(
  "R11-AC5 %s에서 중단하고 새 연결로 실제 파일 정체와 내용을 판별한다",
  async (stop, state) => {
    const fixture = setup(stop === "detached" || stop === "done" ? "global" : "project")
    const { target, other, stage, held, interrupt, previous } = fixture
    await expect(interrupt(stop)).rejects.toMatchObject({ code: "cancelled" })
    const paths = [fixture.database, target, other, stage, held]
    const before = paths.map(stamp)
    expect(reopen(fixture)).toBe(state)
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
    expect(reopen(fixture)).toBe("review")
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

test.each(["session", "observe", "other"] as const)(
  "R11-AC5 의도 기록 뒤 %s 변경은 분리 승인 전에 중단한다",
  async (kind) => {
    const fixture = setup()
    const { interrupt, target, stage, held, other, desktop, previous } = fixture
    await expect(
      interrupt("published", false, (phase) => {
        if (phase !== "prepared") return
        if (kind === "other") writeFileSync(other, "외부 변경")
        else desktop[kind] = true
      }),
    ).rejects.toMatchObject({ code: kind === "other" ? "conflict" : "busy" })
    expect(stamp(target)).toStrictEqual(previous)
    expect(stamp(held)).toBeNull()
    expect(readFileSync(stage)).toStrictEqual(accepted)
    if (kind === "other") expect(readFileSync(other, "utf8")).toBe("외부 변경")
    expect(reopen(fixture)).toBe("review")
  },
)

test.each(["session", "observe"] as const)(
  "R11-AC5 Desktop %s 사용 중이면 의도 저장과 파일 준비를 시작하지 않는다",
  async (kind) => {
    const { database, target, interrupt, desktop, parent, previous } = setup()
    desktop[kind] = true
    await expect(interrupt("ready")).rejects.toMatchObject({ code: "busy" })
    expect(existsSync(database)).toBe(false)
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

test("R11-AC5 첫 준비 단계가 중단돼도 재시작한 원장에 범위·원본·승인본과 준비 파일 정체가 남는다", async () => {
  const { database, target, other, stage, held, interrupt, previous, id, home, cwd } = setup()
  await expect(interrupt("ready")).rejects.toMatchObject({ code: "cancelled" })
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    expect(db.prepare("SELECT * FROM intent").get()).toEqual({
      id,
      scope: "project",
      phase: "ready",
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
})
