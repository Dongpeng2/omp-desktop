import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual, promisify } from "node:util"
import { z } from "zod"
import type { GitStatus, Workspace, WorktreeIntent } from "../shared/session"
import { transaction } from "./database"
import { executable, gitCommand } from "./git/command"
import { headRef, tip } from "./git/head"
import { DesktopError } from "./ipc"
import { inspectRoot } from "./paths"
import type { Projects } from "./projects"
import { file, location, plumbing, present, read, stamp } from "./protection/git-index"

const run = promisify(execFile)
const windows = process.platform === "win32"

async function git(cwd: string, ...args: string[]) {
  const command = gitCommand(cwd)
  const { stdout } = await run(
    command.executable,
    [...command.args, ...args],
    command.options,
  ).catch((error: NodeJS.ErrnoException) => {
    throw new DesktopError(error.code === "ENOENT" ? "unsupported" : "io")
  })
  return stdout.replace(/\r?\n$/, "")
}

function statusConfig(output: string) {
  let format: "sha1" | "sha256" = "sha1"
  let safe = true
  let version = false
  for (const pair of output.split("\0")) {
    if (!pair) continue
    if (/^core\.repositoryformatversion\n[01]$/.test(pair)) version = true
    else if (pair === "extensions.objectformat\nsha256") format = "sha256"
    else if (pair === "extensions.objectformat\nsha1") format = "sha1"
    else if (pair === "core.bare\nfalse") continue
    else if (/^(?:extensions\.|core\.(?:repositoryformatversion|worktree|bare)\b)/.test(pair))
      throw new DesktopError("unsupported")
    else if (
      !/^core\.(?:filemode|ignorecase|logallrefupdates|symlinks)\n(?:true|false)$/.test(pair) &&
      !/^core\.autocrlf\n(?:true|false|input)$/.test(pair) &&
      !/^(?:remote\..+\.(?:url|fetch)|branch\..+\.(?:remote|merge)|user\.(?:name|email))\n/.test(
        pair,
      )
    )
      safe = false
  }
  if (!version) throw new DesktopError("unsupported")
  return { format, safe }
}

async function status(cwd: string, project: string, verify: () => void): Promise<GitStatus> {
  if (!lstatSync(executable, { throwIfNoEntry: false })?.isFile()) return { state: "unavailable" }
  if (!lstatSync(join(cwd, ".git"), { throwIfNoEntry: false })) return { state: "local" }
  const workspace = inspectRoot(cwd)
  const repository = inspectRoot(project)
  if (workspace.displayPath !== cwd || repository.displayPath !== project)
    throw new DesktopError("denied")
  const before = location(workspace, repository, { left: 10_000 })
  const { admin, common } = before
  const config = join(common, "config")
  const observed = new Map<string, string | undefined>()
  function observe(path: string, limit: number) {
    const stat = present(path)
    observed.set(path, stat && stamp(stat))
    if (!stat) return
    if (stat.size > limit) throw new DesktopError("unsupported")
    return read(path, file(path, stat))
  }
  const bytes = observe(config, 1024 * 1024)
  const head = observe(join(admin, "HEAD"), 4096)
  if (!bytes || !head || bytes.includes(0)) throw new DesktopError("unsupported")
  const target = headRef(head, head.length === 65 ? "sha256" : "sha1")
  const loose = "ref" in target ? observe(join(common, target.ref), 65) : undefined
  const packed = observe(join(common, "packed-refs"), 4 * 1024 * 1024)
  if (admin !== common) {
    observe(join(cwd, ".git"), 128 * 1024)
    for (const name of ["gitdir", "commondir"]) observe(join(admin, name), 128 * 1024)
  }
  const recheck = () => {
    verify()
    if (
      present(join(common, "config.lock")) ||
      present(join(common, "packed-refs.lock")) ||
      !isDeepStrictEqual(before, location(workspace, repository, { left: 10_000 }))
    )
      throw new DesktopError("conflict")
    for (const [path, value] of observed) {
      const stat = present(path)
      if ((stat && stamp(file(path, stat))) !== value) throw new DesktopError("conflict")
    }
    if (!read(config, file(config)).equals(bytes)) throw new DesktopError("conflict")
  }

  // Git 설치 폴더에서 확인한 설정 원문만 파싱한다. 사용자 저장소 탐색과 include는 금지한다.
  const neutral = dirname(executable)
  if (present(join(neutral, ".git")) || present(join(neutral, "HEAD")))
    throw new DesktopError("denied")
  const parser = gitCommand(neutral)
  const parsing = run(
    executable,
    [...parser.args, "config", "--no-includes", "--file=-", "--null", "--list"],
    parser.options,
  )
  parsing.child.stdin?.on("error", () => parsing.child.kill()).end(bytes)
  const output = await parsing
  if (output.stderr) throw new DesktopError("unsupported")
  const { format, safe } = statusConfig(output.stdout)
  const oid = "ref" in target ? tip(target.ref, loose, packed, format) : target.oid
  if (oid && oid.length !== (format === "sha1" ? 40 : 64)) throw new DesktopError("unsupported")
  const branch = "ref" in target ? target.ref.slice("refs/heads/".length) : "(detached)"
  const state = oid ? "ready" : "unborn"
  recheck()
  if (!safe) return { state, branch }

  const { args, options } = plumbing(cwd, before)
  const { stdout, stderr } = await run(
    executable,
    [
      ...args,
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "core.excludesFile=/dev/null",
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "--ignore-submodules=all",
      "--untracked-files=all",
      "-z",
    ],
    { ...options, encoding: "utf8" },
  )
  recheck()
  const records = stdout.split("\0")
  if (
    stderr ||
    records[0] !== `# branch.oid ${oid ?? "(initial)"}` ||
    records[1] !== `# branch.head ${branch}`
  )
    throw new DesktopError("conflict")
  let changes = 0
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]
    if (!entry) continue
    if (!entry.startsWith("#")) changes++
    if (entry.startsWith("2 ")) i++ // 이름이 바뀌기 전의 경로는 같은 변경이다.
  }
  return { state, branch, changes }
}

const intentSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  displayPath: z.string().min(1).max(32767),
  branch: z
    .string()
    .min(1)
    .max(240)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  oid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  repoKey: z.string(),
})
type Intent = z.infer<typeof intentSchema>

function repoKey(path: string) {
  const { rootKey, identity } = inspectRoot(path)
  return JSON.stringify([rootKey, identity])
}

function pointer(path: string) {
  const file = lstatSync(path)
  if (!file.isFile() || file.size > 128 * 1024) throw new DesktopError("denied")
  return readFileSync(path, "utf8").trimEnd()
}

// 세션마다 Git 프로세스를 띄우지 않고 양쪽 관리 경로와 공통 저장소의 실제 ID를 대조한다.
function commonKey(cwd: string, linked = false) {
  const dot = join(cwd, ".git")
  if (!linked && lstatSync(dot).isDirectory()) return repoKey(dot)
  const ref = pointer(dot)
  if (!ref.startsWith("gitdir: ")) throw new DesktopError("denied")
  const admin = resolve(cwd, ref.slice(8))
  const common = join(admin, "commondir")
  if (!linked && !lstatSync(common, { throwIfNoEntry: false })) return repoKey(admin)
  const parent = resolve(admin, pointer(common))
  if (
    dirname(admin) !== join(parent, "worktrees") ||
    inspectRoot(admin).displayPath !== admin ||
    resolve(admin, pointer(join(admin, "gitdir"))) !== dot
  )
    throw new DesktopError("denied")
  return repoKey(parent)
}

async function head(cwd: string) {
  const [top, common, oid] = (
    await git(
      cwd,
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
      "--verify",
      "HEAD^{commit}",
    )
  ).split(/\r?\n/)
  if (
    !top ||
    !common ||
    !oid ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) ||
    inspectRoot(top).displayPath !== cwd
  )
    throw new DesktopError("unsupported")
  return { repoKey: repoKey(common), oid }
}

async function checkBranch(cwd: string, branch: string) {
  if (
    !branch ||
    branch.length > 240 ||
    branch.startsWith("-") ||
    /[\p{Cc}\p{Cf}]|@\{/u.test(branch)
  )
    throw new DesktopError("invalid")
  const exact = await git(cwd, "check-ref-format", "--branch", branch).catch(() => undefined)
  if (exact !== branch) throw new DesktopError("invalid")
}

async function unused(cwd: string, branch: string) {
  if (
    await git(cwd, "for-each-ref", "--ignore-case", "--format=%(refname)", `refs/heads/${branch}`)
  )
    throw new DesktopError("conflict")
}

export class Worktrees {
  private readonly busy = new Set<string>()

  constructor(
    private readonly db: DatabaseSync,
    private readonly projects: Projects,
  ) {}

  require(projectId: string, workspaceId: string): Workspace {
    const project = this.projects.require(projectId)
    if (workspaceId === project.workspaceId)
      return { projectId, workspaceId, displayPath: project.displayPath, kind: "local" }
    const row = this.db
      .prepare(`SELECT displayPath,rootKey,identity,repoKey FROM workspaces
      WHERE projectId=? AND id=? AND kind='worktree' AND retiredAt IS NULL`)
      .get(projectId, workspaceId)
    if (typeof row?.displayPath !== "string") throw new DesktopError("denied")
    const root = inspectRoot(row.displayPath)
    if (
      root.rootKey !== row.rootKey ||
      root.displayPath !== row.displayPath ||
      root.identity !== row.identity ||
      commonKey(project.displayPath) !== row.repoKey ||
      commonKey(root.displayPath, true) !== row.repoKey
    )
      throw new DesktopError("denied")
    return { projectId, workspaceId, displayPath: root.displayPath, kind: "worktree" }
  }

  async status(projectId: string, workspaceId: string): Promise<GitStatus> {
    const { displayPath } = this.require(projectId, workspaceId)
    const project = this.projects.require(projectId)
    const verify = () => {
      if (
        this.require(projectId, workspaceId).displayPath !== displayPath ||
        this.local(projectId, project.revision) !== project.displayPath
      )
        throw new DesktopError("stale")
    }
    const result = await status(displayPath, project.displayPath, verify).catch(() => ({
      state: "unavailable" as const,
    }))
    verify()
    return result
  }

  private local(projectId: string, revision: number) {
    const project = this.projects.require(projectId)
    if (project.revision !== revision) throw new DesktopError("stale")
    return project.displayPath
  }

  private checkTarget(intent: Intent, revision: number, fresh: boolean) {
    const { projectId, displayPath, id, repoKey } = intent
    const cwd = this.local(projectId, revision)
    if (commonKey(cwd) !== repoKey || displayPath !== join(dirname(cwd), `omp-${id}`))
      throw new DesktopError("stale")
    if (fresh && lstatSync(displayPath, { throwIfNoEntry: false }))
      throw new DesktopError("conflict")
    const key = windows ? displayPath.toLowerCase() : displayPath
    for (const { rootKey } of this.db
      .prepare("SELECT rootKey FROM workspaces WHERE retiredAt IS NULL")
      .iterate()) {
      if (
        typeof rootKey !== "string" ||
        rootKey === key ||
        key.startsWith(join(rootKey, sep)) ||
        rootKey.startsWith(join(key, sep))
      )
        throw new DesktopError("conflict")
    }
    return cwd
  }

  async create(
    projectId: string,
    branch: string,
    confirm: (target: string, oid: string) => Promise<void>,
  ): Promise<Workspace> {
    const project = this.projects.require(projectId)
    const cwd = project.displayPath
    const id = randomUUID()
    const displayPath = join(dirname(cwd), `omp-${id}`)
    if (!lstatSync(join(cwd, ".git"), { throwIfNoEntry: false }))
      throw new DesktopError("unsupported")
    await checkBranch(cwd, branch)
    const intent = {
      id,
      projectId,
      displayPath,
      branch,
      ...(await head(this.local(projectId, project.revision))),
    }
    await unused(this.local(projectId, project.revision), branch)
    this.checkTarget(intent, project.revision, true)
    await confirm(displayPath, intent.oid)
    if (this.busy.has(intent.repoKey)) throw new DesktopError("busy")
    this.busy.add(intent.repoKey)
    try {
      this.checkTarget(intent, project.revision, true)
      await unused(cwd, branch)
      const current = await head(this.local(projectId, project.revision))
      if (current.oid !== intent.oid || current.repoKey !== intent.repoKey)
        throw new DesktopError("stale")
      this.checkTarget(intent, project.revision, true)
      this.db
        .prepare(`INSERT INTO worktreeIntents(id,projectId,displayPath,branch,oid,repoKey,createdAt)
        VALUES (?,?,?,?,?,?,?)`)
        .run(id, projectId, displayPath, branch, intent.oid, intent.repoKey, Date.now())
      await git(cwd, "worktree", "add", "-b", branch, displayPath, intent.oid)
      return await this.register(intent, project.revision)
    } finally {
      this.busy.delete(intent.repoKey)
    }
  }

  pending(projectId: string): WorktreeIntent[] {
    return this.db
      .prepare("SELECT * FROM worktreeIntents WHERE projectId=? ORDER BY createdAt,id")
      .all(projectId)
      .map((row) => {
        const { id, displayPath, branch, oid } = intentSchema.parse(row)
        return { id, projectId, displayPath, branch, oid }
      })
  }

  async recover(
    projectId: string,
    id: string,
    confirm: (target: string, branch: string, oid: string) => Promise<void>,
  ): Promise<Workspace> {
    const { revision } = this.projects.require(projectId)
    const row = this.db
      .prepare("SELECT * FROM worktreeIntents WHERE projectId=? AND id=?")
      .get(projectId, id)
    if (!row) throw new DesktopError("notFound")
    const intent = intentSchema.parse(row)
    this.checkTarget(intent, revision, false)
    const target = inspectRoot(intent.displayPath)
    if (target.displayPath !== intent.displayPath) throw new DesktopError("stale")
    await confirm(intent.displayPath, intent.branch, intent.oid)
    if (this.busy.has(intent.repoKey)) throw new DesktopError("busy")
    this.busy.add(intent.repoKey)
    try {
      return await this.register(intent, revision, target.identity)
    } finally {
      this.busy.delete(intent.repoKey)
    }
  }

  private async register(intent: Intent, revision: number, identity?: string): Promise<Workspace> {
    const { projectId, displayPath, branch, oid, repoKey, id } = intent
    const cwd = this.checkTarget(intent, revision, false)
    const root = inspectRoot(displayPath)
    if (root.displayPath !== displayPath || (identity && identity !== root.identity))
      throw new DesktopError("stale")
    const list = await git(cwd, "worktree", "list", "--porcelain", "-z")
    const matched = list.split("\0\0").some((entry) => {
      const [path, commit, ref] = entry.split("\0")
      return (
        path?.startsWith("worktree ") &&
        resolve(path.slice(9)) === displayPath &&
        commit === `HEAD ${oid}` &&
        ref === `branch refs/heads/${branch}`
      )
    })
    this.local(projectId, revision)
    if (
      !matched ||
      inspectRoot(displayPath).identity !== root.identity ||
      commonKey(displayPath, true) !== repoKey
    )
      throw new DesktopError("stale")
    const current = await head(displayPath)
    if (current.oid !== oid || current.repoKey !== repoKey) throw new DesktopError("stale")
    return transaction(this.db, () => {
      this.checkTarget(intent, revision, false)
      this.db
        .prepare(`INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,repoKey,identity)
        VALUES (?,?,'worktree',?,?,?,?)`)
        .run(id, projectId, root.rootKey, displayPath, repoKey, root.identity)
      const result = this.db
        .prepare(
          `DELETE FROM worktreeIntents WHERE id=? AND projectId=? AND displayPath=? AND branch=? AND oid=? AND repoKey=?`,
        )
        .run(id, projectId, displayPath, branch, oid, repoKey)
      if (!result.changes) throw new DesktopError("stale")
      return this.require(projectId, id)
    })
  }
}
