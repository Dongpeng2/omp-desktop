import { hash, randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { directory, file, location, present, stamp } from "../protection/git-index"
import type { Helper } from "../protection/mutation"
import { type Objects, safeFile } from "../protection/objects"
import { bindIndexLock, confirmIndexIntent, indexIntent } from "./index-intent"
import type { Source } from "./review"
import { readBackup, snapshot, verifyCopy } from "./staging-evidence"
import { commands, send } from "./staging-probe"
import { metadata, type Pending, type Plan, pending, stagingReceipt } from "./staging-receipt"

type Environment = { objects: Objects; git: string }
type Reviewed = Plan & {
  folder: string
  location: { admin: string; common: string; database: string }
  candidate: Buffer
  refresh(): Promise<Omit<Pending["approved"], "id">>
  check(): void
  recheck(): Promise<void>
}
const schema = `CREATE TABLE staging(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL UNIQUE, record TEXT NOT NULL,
  binding TEXT, intent TEXT, CHECK ((binding IS NULL) = (intent IS NULL))
) STRICT`

function check(ok: unknown): asserts ok {
  if (!ok) throw new DesktopError("stale")
}

// 원문·비교 요청이 들어 있는 계획은 이 투영을 거쳐야만 시험 DB로 보낸다.
export function stagingRecord(
  plan: Plan,
  objects: string,
  config: Pending["config"],
  backup: string,
) {
  const state = plan.object
  if (!plan.desired || !plan.oid || !plan.work || !state?.fanIdentity)
    throw new DesktopError("unsupported")
  return pending.parse({
    id: randomUUID(),
    o1Token: randomUUID(),
    format: plan.format,
    oid: plan.oid,
    admin: plan.adminIdentity,
    objects,
    fan: state.fanIdentity,
    approved: { id: randomUUID(), ...metadata.parse(plan) },
    work: plan.work,
    target:
      state.kind === "new"
        ? { kind: state.kind, packs: state.packs }
        : { kind: state.kind, stamp: state.stamp, sha256: state.sha256 },
    config: { identity: config.identity, sha256: config.sha256 },
    backup: { sha256: backup, length: plan.desired.bytes.length },
    review: {
      projectId: plan.link.projectId,
      workspaceId: plan.link.workspaceId,
      path: plan.path,
      proof: plan.proof,
    },
  })
}

function isolation(objects: Objects) {
  const folder = dirname(objects.directory)
  const base = dirname(folder)
  if (
    dirname(base) !== realpathSync.native(tmpdir()) ||
    !/^omp-loose-probe-[A-Za-z0-9]{6}$/.test(basename(base))
  )
    throw new DesktopError("unsupported")
  return { base, folder }
}

function sidecar(folder: string, mode: "prepare" | "publish" | "read") {
  const path = join(folder, "git-staging.sqlite")
  const existing = present(path)
  if (existing) file(path, existing)
  else check(mode === "prepare")
  for (const suffix of ["-wal", "-shm", "-journal"]) check(!present(path + suffix))
  const db = new DatabaseSync(path, { readOnly: mode === "read" })
  try {
    if (!existing) db.exec(`BEGIN IMMEDIATE; ${schema}; PRAGMA user_version=1; COMMIT`)
    using model = new DatabaseSync(":memory:")
    model.exec(schema)
    const sql = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name"
    if (
      db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
      !isDeepStrictEqual(db.prepare(sql).all(), model.prepare(sql).all())
    )
      throw new DesktopError("unsupported")
    if (mode !== "read") db.exec("PRAGMA synchronous=FULL")
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function objectPath(common: string, row: Pending) {
  const objects = join(common, "objects")
  const fan = join(objects, row.oid.slice(0, 2))
  check(directory(objects) === row.objects && directory(fan) === row.fan)
  check(!present(join(fan, `.omp-${row.o1Token}.tmp`)))
  return join(fan, row.oid.slice(2))
}

function admit(path: string, row: Pending) {
  if (row.target.kind === "new") {
    check(!present(path))
    return
  }
  const stat = file(path)
  const age = Date.now() - Number(stat.mtimeMs)
  if (age < 0 || age >= 2 * 86400_000) throw new DesktopError("unsupported")
  check(stamp(stat) === row.target.stamp && snapshot(path, 1114112).sha256 === row.target.sha256)
}

function receipt(path: string) {
  const { identity, sha256, mtime } = snapshot(path, 1114112)
  return { identity, sha256, mtime }
}

// 합성 승인으로만 사용한다. O1과 I1O 사이의 재개봉은 관찰만 가능하고 게시 권한을 복원하지 않는다.
export async function prepareStaging(plan: Reviewed, env: Environment & { indexProbe: Helper }) {
  const { admin, common, database } = plan.location
  const { desired, candidate } = plan
  if (
    admin !== common ||
    !desired ||
    !plan.work ||
    !plan.object?.fanIdentity ||
    desired.bytes.length > 1024 * 1024 ||
    candidate.length > 1024 * 1024
  )
    throw new DesktopError("unsupported")
  const { objects, indexProbe, git } = env
  const { base, folder } = isolation(objects)
  const root = inspectRoot(dirname(admin))
  if (
    plan.folder !== folder ||
    dirname(root.displayPath) !== base ||
    !/^root-[A-Za-z0-9]{6}$/.test(basename(root.displayPath))
  )
    throw new DesktopError("unsupported")
  plan.check()
  check(root.identity === plan.rootIdentity && directory(admin) === plan.adminIdentity)
  const work = await safeFile(root, plan.path)
  const original = snapshot(join(admin, "index"))
  const row = stagingRecord(
    plan,
    database,
    snapshot(join(common, "config")),
    hash("sha256", desired.bytes),
  )
  const target = objectPath(common, row)
  admit(target, row)
  const { approved } = row
  const { id, scopeSha256 } = approved
  check(
    original.identity === approved.originalIdentity && original.sha256 === approved.originalSha256,
  )
  check(hash("sha256", candidate) === approved.candidateSha256)
  const command = commands(root.displayPath, row, work.parentIdentity)
  using db = sidecar(folder, "prepare")
  check((await objects.put(desired.bytes)) === row.backup.sha256)
  check((await objects.put(original.bytes)) === approved.originalSha256)
  check((await objects.put(candidate)) === approved.candidateSha256)
  const saved = await readBackup(objects, row)
  const current = { id, kind: "ordinary", status: "approved", ...(await plan.refresh()) }
  const proposal = indexIntent(approved, current)
  check(proposal)
  const pending = JSON.stringify(row)
  db.prepare("INSERT INTO staging VALUES(?,?,?,NULL,NULL)").run(id, scopeSha256, pending)
  admit(target, row)
  const response = await send(base, indexProbe, command.object, saved.desired, plan.check)
  if (row.target.kind === "loose") admit(target, row)
  const observed = receipt(target)
  check(response === `${row.target.kind === "new" ? "CREATED" : "REUSED"} ${observed.identity}`)
  const sealed = stagingReceipt({ ...row, receipt: observed })
  check(sealed)
  const { binding } = sealed
  const record = JSON.stringify(sealed.row)
  const intent = JSON.stringify(proposal)
  const result = db
    .prepare(`UPDATE staging SET record=?,binding=?,intent=?
    WHERE id=? AND scope=? AND record=? AND binding IS NULL AND intent IS NULL`)
    .run(record, sealed.binding, intent, id, scopeSha256, pending)
  check(result.changes === 1)
  let consumed = false
  async function publish() {
    check(!consumed)
    consumed = true
    plan.check()
    using journal = sidecar(folder, "publish")
    const { next, desired } = await readBackup(objects, row)
    await verifyCopy(base, git, common, row, next, desired)
    await plan.recheck()
    if (row.target.kind === "loose") admit(target, row)
    check(isDeepStrictEqual(receipt(objectPath(common, row)), observed))
    const matches = "id=? AND scope=? AND record=? AND binding=? AND intent=?"
    const values = [id, scopeSha256, record, binding]
    let expected = intent
    function guard() {
      plan.check()
      check(journal.prepare(`SELECT 1 FROM staging WHERE ${matches}`).get(...values, expected))
    }
    guard()
    await send(base, indexProbe, command.index(next.length, observed), next, guard, (lock) => {
      const bound = bindIndexLock(proposal, current, lock)
      check(bound)
      expected = JSON.stringify(bound)
      const changed = journal
        .prepare(`UPDATE staging SET intent=? WHERE ${matches}`)
        .run(expected, ...values, intent)
      check(changed.changes === 1)
    })
    guard()
  }
  return { id, publish }
}

export async function reopenStaging(
  { objects, git }: Environment,
  id: string,
  locate: (projectId: string, workspaceId: string) => Source | undefined,
) {
  const unknown = { status: "unverified" as const }
  try {
    const { base, folder } = isolation(objects)
    using db = sidecar(folder, "read")
    const query = db.prepare("SELECT scope,record,binding,intent FROM staging WHERE id=?")
    const saved = query.get(id)
    check(saved && typeof saved.record === "string" && typeof saved.intent === "string")
    const sealed = stagingReceipt(JSON.parse(saved.record))
    check(sealed && sealed.binding === saved.binding)
    const { row } = sealed
    const { review, approved } = row
    check(approved.id === id && saved.scope === approved.scopeSha256)
    const source = locate(review.projectId, review.workspaceId)
    check(source && source.folder === folder && source.workspace.identity === approved.rootIdentity)
    const { workspace, repository, check: verifyAccess } = source
    verifyAccess()
    check(workspace.identity === repository.identity && dirname(workspace.displayPath) === base)
    const { admin, common, adminIdentity, database } = location(workspace, repository, {
      left: 10_000,
    })
    check(
      admin === common &&
        row.admin === approved.adminIdentity &&
        adminIdentity === row.admin &&
        database === row.objects,
    )
    const work = await safeFile(workspace, review.path)
    const backup = await readBackup(objects, row)
    const index = join(admin, "index")
    const savedIntent = JSON.parse(saved.intent)
    function observe() {
      verifyAccess()
      check(isDeepStrictEqual(query.get(id), saved) && !present(`${index}.lock`))
      const file = snapshot(work.path)
      const config = snapshot(join(common, "config"))
      check(
        file.identity === row.work.identity &&
          file.sha256 === row.work.sha256 &&
          config.identity === row.config.identity &&
          config.sha256 === row.config.sha256,
      )
      const { bytes, identity, mtime } = snapshot(index)
      return confirmIndexIntent(
        savedIntent,
        { ...approved, kind: "ordinary", status: "approved" },
        { bytes, identity, mtime, lockIdentity: null },
      ).index
    }
    const state = observe()
    check(state !== "unverified")
    const target = objectPath(common, row)
    if (!present(target)) {
      if (state !== "candidate" || present(join(common, "objects", "pack"))) return unknown
      return { ...unknown, proposal: { oid: row.oid, sha256: row.backup.sha256 } }
    }
    check(isDeepStrictEqual(receipt(target), row.receipt))
    await verifyCopy(
      base,
      git,
      common,
      row,
      state === "candidate" ? backup.next : backup.original,
      backup.desired,
    )
    check(observe() === state && isDeepStrictEqual(receipt(objectPath(common, row)), row.receipt))
    return { status: state === "candidate" ? ("applied" as const) : ("not-applied" as const) }
  } catch (error) {
    if (
      error instanceof DesktopError ||
      error instanceof SyntaxError ||
      (error instanceof Error && "code" in error)
    )
      return unknown
    throw error
  }
}
