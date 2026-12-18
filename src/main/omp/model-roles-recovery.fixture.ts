import { hash, randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import type { BrowserWindow } from "electron"
import { z } from "zod"
import { chatApi } from "../../shared/chat"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { inspectRoot, within } from "../paths"
import { Projects } from "../projects"
import { type Helper, mutate, type Phase } from "../protection/mutation"
import { Runtime } from "../runtime"
import { SessionIndex } from "../session-index"
import { Sessions } from "../sessions"
import { OmpUpdates } from "../updates/omp"
import { modelRoleCandidate, readRecordedRoles } from "./model-roles"
import { type RoleIntent, roleIntent, roleLedger } from "./model-roles-ledger.fixture"
import { readProfile } from "./profile"

export const original = Buffer.from("modelRoles:\n  plan: local/alpha\n")
export const accepted = Buffer.from("modelRoles:\n  plan: local/beta\n")
const models = [
  { provider: "local", id: "alpha", name: "기존", reasoning: false },
  { provider: "local", id: "beta", name: "선택", reasoning: false },
]

export function stamp(path: string) {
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

function controller(base: string, cwd: string) {
  const db = openDatabase(base)
  const projects = new Projects(db)
  const { projectId, workspaceId, revision } = projects.accept(projects.candidate(cwd).candidateId)
  const index = new SessionIndex(db)
  const { sessionId } = index.add(projectId, workspaceId, {
    storeKey: "synthetic",
    ompSessionId: randomUUID(),
    title: "",
  })
  const key = { projectId, workspaceId, sessionId, generation: randomUUID() }
  const flushes: boolean[] = []
  let enabled = true
  const handlers = new Map<string, (input: unknown) => unknown>()
  // 편집기만 합성한다. 동결·초안 검증·연결 해제는 실제 Desktop 경로다.
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isEnabled: () => enabled,
    setEnabled(value: boolean) {
      enabled = value
    },
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send(channel: string, { id, release }: { id: string; release: boolean }) {
        if (channel !== "chat:flush") throw new Error(channel)
        flushes.push(release)
        if (!release) {
          const flushed = handlers.get(chatApi.flushed.channel)
          if (!flushed) throw new Error("편집기 응답 누락")
          flushed({ id, ok: true, editor: { ...key, revision: 0 } })
        }
      },
    }),
  }) as unknown as BrowserWindow
  const unexpected = () => {
    throw new Error("업데이트 금지")
  }
  const runtime = new Runtime(win, db, base, () => true, new OmpUpdates(unexpected, unexpected))
  const sessions = new Sessions(win, db, projects, runtime, () => true, base)
  Object.assign(sessions, { editor: key })
  const bind: Parameters<Runtime["bind"]>[0] = (op, run) => {
    handlers.set(op.channel, run as (input: unknown) => unknown)
  }
  runtime.bind(bind, sessions)
  sessions.bind(bind)
  return { db, runtime, sessions, win, flushes, key, index, revision }
}

type Stop = Phase | "pending" | "done"

export function trial(
  base: string,
  scope: "global" | "project",
  objectHelper: Helper,
  pause: (phase: Stop) => Promise<never> = async () => {
    throw new DesktopError("cancelled")
  },
  projectSeed = original,
) {
  if (
    !/^desktop-intent-[a-zA-Z0-9]{6}$/.test(basename(base)) ||
    within(dirname(base), basename(base)) !== base ||
    readdirSync(base).length
  )
    throw new DesktopError("denied")
  const home = join(base, "합성 홈")
  const cwd = join(base, "합성 작업")
  const env = { HOME: home, USERPROFILE: home }
  const global = join(home, ".omp", "agent")
  const project = join(cwd, ".omp")
  for (const dir of [global, project]) {
    mkdirSync(dir, { recursive: true })
    const seed = dir === project ? projectSeed : original
    writeFileSync(join(dir, "config.yml"), seed, { flag: "wx" })
  }
  const database = join(base, scope === "project" ? "desktop.sqlite" : "intent.sqlite")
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
  const layers = {
    global: { configYml: readFileSync(join(global, "config.yml")) },
    project: { configYml: readFileSync(join(project, "config.yml")) },
  }
  function review(choice: Parameters<typeof modelRoleCandidate>[3]) {
    return modelRoleCandidate(layers, scope, "plan", choice, models)
  }
  const request = {
    kind: "write" as const,
    id,
    root,
    rootIdentity: inspectRoot(root).identity,
    parentIdentity: inspectRoot(parent).identity,
    relativePath: scope === "global" ? ".omp/agent/config.yml" : ".omp/config.yml",
    previous,
  }
  const app = controller(base, cwd)
  const reservation = { projectId: app.key.projectId, parentId: request.parentIdentity, id }
  const owners = [home, cwd, global, project].map(inspectRoot)
  function checkAccess() {
    if (!app.runtime.active || app.runtime.pids.length || app.win.isEnabled())
      throw new DesktopError("busy")
    app.sessions.requireUpdate()
    for (const owner of owners) {
      const current = inspectRoot(owner.displayPath)
      if (current.identity !== owner.identity || current.displayPath !== owner.displayPath)
        throw new DesktopError("conflict")
    }
    const actual = stamp(other)
    if (!actual || actual.identity !== sibling.identity || actual.sha256 !== sibling.sha256)
      throw new DesktopError("conflict")
  }
  async function frozen<T>(save: () => Promise<T>) {
    const { runtime, sessions } = app
    if (runtime.active) throw new DesktopError("busy")
    sessions.requireUpdate()
    const thaw = await sessions.freeze().catch((error) => {
      if (error instanceof DesktopError && error.code === "stale") throw new DesktopError("busy")
      throw error
    })
    try {
      sessions.requireUpdate()
      return await runtime.exclusive(async () => {
        await runtime.release()
        checkAccess()
        return save()
      })
    } finally {
      thaw?.()
    }
  }

  function interrupt(
    stop?: Stop,
    beforeRecord = false,
    during?: (phase: Phase) => void | Promise<void>,
    write = mutate,
  ) {
    const choice = { provider: "local", id: "beta" }
    const bytes = review(choice)
    const nextFile = { bytes, sha256: hash("sha256", bytes) }
    return frozen(async () => {
      const expected = readRecordedRoles(cwd, fingerprint, models, env)
      if (scope === "global") closeSync(openSync(database, "wx"))
      using db = new DatabaseSync(database, { enableForeignKeyConstraints: true })
      db.exec("PRAGMA synchronous=FULL")
      if (scope === "project") {
        db.exec(roleLedger)
        const intent: RoleIntent = {
          id,
          createdAt: Date.now(),
          scope,
          role: "plan",
          phase: "pending",
          ...app.key,
          projectRevision: app.revision,
          trustedIdentity: request.rootIdentity,
          home: inspectRoot(home).identity,
          cwd: request.rootIdentity,
          agent: inspectRoot(global).identity,
          project: request.parentIdentity,
          originalId: previous.identity,
          originalHash: previous.sha256,
          acceptedHash: nextFile.sha256,
          otherId: sibling.identity,
          otherHash: sibling.sha256,
          profileHash: fingerprint,
          modelsHash: hash("sha256", JSON.stringify(models)),
          stagedId: null,
          completion: null,
          done: 0,
          verifiedHash: null,
        }
        const fields = Object.keys(intent)
        db.prepare(
          `INSERT INTO roleIntents (${fields.join()}) VALUES (${fields.map((key) => `:${key}`)})`,
        ).run(roleIntent.parse(intent))
      } else {
        // 기존 전역 강제 종료 시험은 프로젝트 원장을 사용하지 않는다.
        db.exec(`CREATE TABLE intent (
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
          nextFile.sha256,
          sibling.identity,
          sibling.sha256,
        )
      }
      const table = scope === "project" ? "roleIntents" : "intent"
      const record = db.prepare(
        `UPDATE ${table} SET phase=?, stagedId=coalesce(stagedId,?) WHERE id=? AND phase=?`,
      )
      let last = "pending"
      if (stop === "pending") await pause("pending")
      await write(objectHelper, { ...request, next: nextFile }, async (phase, identity) => {
        await during?.(phase)
        if (phase === stop && beforeRecord) await pause(phase)
        checkAccess()
        if (record.run(phase, identity ?? null, id, last).changes !== 1)
          throw new DesktopError("conflict")
        last = phase
        if (phase === stop) await pause(phase)
      })
      // 도우미의 DONE 이후 최종 영수증을 남기기 직전에 종료한다.
      if (stop === "done") await pause("done")
      checkAccess()
      const state = reopen({ database, home, cwd, reservation })
      if (state !== "published-match" && state !== "published-held")
        throw new DesktopError("conflict")
      const next = readProfile(cwd, env).fingerprint
      if (next === fingerprint) throw new DesktopError("conflict")
      const roles = readRecordedRoles(cwd, next, models, env)
      expected[scope].plan = choice
      if (!isDeepStrictEqual(roles, expected)) throw new DesktopError("conflict")
      if (scope === "project") {
        // mutate가 DONE까지 확인한 같은 독점 구간에서만 결과와 근거를 함께 커밋한다.
        const completed = db
          .prepare(
            `UPDATE roleIntents SET completion=?, done=1, verifiedHash=?
             WHERE id=? AND phase='published' AND completion IS NULL AND profileHash=?`,
          )
          .run(state === "published-held" ? "held-kept" : "accepted", next, id, fingerprint)
        if (completed.changes !== 1) throw new DesktopError("conflict")
      }
      return roles
    })
  }
  return {
    database,
    target,
    other,
    stage,
    held,
    models,
    review,
    interrupt,
    previous,
    id,
    home,
    cwd,
    parent,
    reservation,
    access(projectId: string = app.key.projectId, parentId = request.parentIdentity) {
      const same = projectId === app.key.projectId || parentId === request.parentIdentity
      const state = reopen({
        database,
        home,
        cwd,
        runtime: app.runtime,
        reservation: { projectId, parentId, id: same ? id : undefined },
      })
      const allowed = state === "clear" || state === "accepted"
      return { write: allowed, session: allowed, observe: allowed, display: allowed }
    },
    ...app,
  }
}

type Recovery = {
  database: string
  home: string
  cwd: string
  runtime?: Runtime
  reservation?: { projectId: string; parentId: string; id?: string }
}

export function reopen({ database, home, cwd, reservation, runtime }: Recovery, read = stamp) {
  try {
    const base = dirname(database)
    const legacy = basename(database) === "intent.sqlite"
    if (within(base, legacy ? "intent.sqlite" : "desktop.sqlite") !== database) return "review"
    using db = new DatabaseSync(database, { readOnly: true })
    const [row, extra] = legacy
      ? db.prepare("SELECT * FROM intent LIMIT 2").all()
      : db
          .prepare(
            `SELECT * FROM roleIntents WHERE ? IS NULL OR projectId=? OR project=?
             ORDER BY completion IS 'accepted', createdAt DESC LIMIT 2`,
          )
          .all(
            reservation?.projectId ?? null,
            reservation?.projectId ?? null,
            reservation?.parentId ?? null,
          )
    if (!row) return reservation && !reservation.id ? "clear" : "review"
    if (extra && extra.completion !== "accepted") return "review"
    if (legacy) {
      if (row.scope !== "global" || !z.uuid().safeParse(row.id).success) return "review"
    } else {
      const intent = roleIntent.safeParse(row)
      if (!intent.success) return "review"
      const { projectId, projectRevision, trustedIdentity, workspaceId, sessionId } = intent.data
      if (row.completion === "accepted")
        return !reservation?.id || row.id === reservation.id ? "accepted" : "review"
      const trusted = db
        .prepare(
          `SELECT 1 FROM projects p JOIN workspaces w ON w.projectId=p.id
           JOIN sessions s ON s.workspaceId=w.id
           WHERE p.id=? AND p.retiredAt IS NULL AND p.revision=? AND p.trustedIdentity=?
           AND w.id=? AND w.retiredAt IS NULL AND w.identity=? AND w.displayPath=?
           AND w.kind='local' AND w.displayPath=p.displayPath AND w.rootKey=p.rootKey
           AND w.identity=p.trustedIdentity AND s.id=?`,
        )
        .get(
          projectId,
          projectRevision,
          trustedIdentity,
          workspaceId,
          intent.data.cwd,
          cwd,
          sessionId,
        )
      if (
        !trusted ||
        (reservation &&
          (reservation.projectId !== row.projectId || reservation.parentId !== row.project))
      )
        return "untrusted"
    }
    if (runtime && (runtime.active || runtime.pids.length)) return "review"
    if (within(base, "합성 홈") !== home || within(base, "합성 작업") !== cwd) return "review"
    if (inspectRoot(cwd).identity !== row.cwd) return "untrusted"
    if (inspectRoot(home).identity !== row.home) return "review"
    const agent = within(home, ".omp/agent")
    const project = within(cwd, ".omp")
    if (inspectRoot(agent).identity !== row.agent || inspectRoot(project).identity !== row.project)
      return "review"
    const parent = row.scope === "global" ? agent : project
    const other = read(join(row.scope === "global" ? project : agent, "config.yml"))
    if (!other || other.identity !== row.otherId || other.sha256 !== row.otherHash) return "review"
    const stageName = `.omp-desktop-${row.id}.stage`
    const heldName = `.omp-desktop-${row.id}.held`
    for (const dir of [agent, project]) {
      for (const name of readdirSync(dir)) {
        if (dir === parent && (name === stageName || name === heldName)) continue
        if (/^\.omp-desktop-.*\.(stage|held)$/i.test(name)) return "review"
      }
    }
    const target = read(join(parent, "config.yml"))
    const stage = read(join(parent, stageName))
    const held = read(join(parent, heldName))
    if (
      target &&
      target.identity === row.originalId &&
      target.sha256 === row.originalHash &&
      !held
    ) {
      if (row.phase === "pending" && !stage && row.stagedId === null) return "original"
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
      if (row.completion === "held-kept") return originalHeld ? "held-kept" : "review"
      if (originalHeld) return "published-held"
      if (!held) return "published-match"
    }
    return "review"
  } catch (error) {
    if (error instanceof DesktopError) return "review"
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ERR_SQLITE_ERROR" || "syscall" in error)
    )
      return "review"
    throw error
  }
}
