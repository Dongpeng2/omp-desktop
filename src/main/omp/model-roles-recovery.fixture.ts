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
  const { projectId, workspaceId } = projects.accept(projects.candidate(cwd).candidateId)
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
    webContents: {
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
    },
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
  return { db, runtime, sessions, win, flushes, key, index }
}

type Stop = Phase | "pending" | "done"

export function trial(
  base: string,
  scope: "global" | "project",
  objectHelper: Helper,
  pause: (phase: Stop) => Promise<never> = async () => {
    throw new DesktopError("cancelled")
  },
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
    writeFileSync(join(dir, "config.yml"), original, { flag: "wx" })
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
  const app = controller(base, cwd)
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
  ) {
    return frozen(async () => {
      const expected = readRecordedRoles(cwd, fingerprint, models, env)
      closeSync(openSync(database, "wx"))
      using db = new DatabaseSync(database)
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
      if (stop === "pending") await pause("pending")
      await mutate(objectHelper, request, async (phase, identity) => {
        await during?.(phase)
        if (phase === stop && beforeRecord) await pause(phase)
        checkAccess()
        if (record.run(phase, identity ?? null, id).changes !== 1)
          throw new DesktopError("conflict")
        if (phase === stop) await pause(phase)
      })
      // 도우미의 DONE 이후 최종 영수증을 남기기 직전에 종료한다.
      if (stop === "done") await pause("done")
      checkAccess()
      if (reopen({ database, home, cwd }) !== "accepted") throw new DesktopError("conflict")
      const next = readProfile(cwd, env).fingerprint
      if (next === fingerprint) throw new DesktopError("conflict")
      const roles = readRecordedRoles(cwd, next, models, env)
      expected[scope].plan = { provider: "local", id: "beta" }
      if (!isDeepStrictEqual(roles, expected)) throw new DesktopError("conflict")
      return roles
    })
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
    parent,
    ...app,
  }
}

export function reopen({ database, home, cwd }: { database: string; home: string; cwd: string }) {
  try {
    const base = dirname(database)
    if (
      within(base, "intent.sqlite") !== database ||
      within(base, "합성 홈") !== home ||
      within(base, "합성 작업") !== cwd
    )
      return "review"
    using db = new DatabaseSync(database, { readOnly: true })
    const [row, extra] = db.prepare("SELECT * FROM intent LIMIT 2").all()
    if (extra || !row || !z.uuid().safeParse(row.id).success) return "review"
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
    const stageName = `.omp-desktop-${row.id}.stage`
    const heldName = `.omp-desktop-${row.id}.held`
    for (const dir of [agent, project]) {
      for (const name of readdirSync(dir)) {
        if (dir === parent && (name === stageName || name === heldName)) continue
        if (/^\.omp-desktop-.*\.(stage|held)$/i.test(name)) return "review"
      }
    }
    const target = stamp(join(parent, "config.yml"))
    const stage = stamp(join(parent, stageName))
    const held = stamp(join(parent, heldName))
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
      if (originalHeld) return "published-held"
      if (!held) return "accepted"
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
