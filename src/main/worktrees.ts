import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { z } from "zod"
import type { GitStatus, Workspace, WorktreeIntent } from "../shared/session"
import { transaction } from "./database"
import { DesktopError } from "./ipc"
import { inspectRoot } from "./paths"
import type { Projects } from "./projects"

const run = promisify(execFile)
const windows = process.platform === "win32"
const executable = windows ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git"

export function gitCommand(cwd: string) {
  return {
    executable,
    args: [
      "--no-optional-locks",
      "--no-lazy-fetch",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "submodule.recurse=false",
      "-c",
      "status.submoduleSummary=false",
      "-c",
      "credential.helper=",
    ],
    options: {
      cwd,
      shell: false as const,
      windowsHide: true as const,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        PATH: windows ? "C:\\Program Files\\Git\\cmd;C:\\Windows\\System32" : "/usr/bin:/bin",
        SystemRoot: process.env.SystemRoot,
        GIT_CEILING_DIRECTORIES: dirname(cwd),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        GIT_ALLOW_PROTOCOL: "",
        LC_ALL: "C",
      },
    },
  }
}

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

async function status(cwd: string, verify: () => void): Promise<GitStatus> {
  if (!lstatSync(executable, { throwIfNoEntry: false })?.isFile()) return { state: "unavailable" }
  if (!lstatSync(join(cwd, ".git"), { throwIfNoEntry: false })) return { state: "local" }
  const top = await git(cwd, "rev-parse", "--show-toplevel")
  if (inspectRoot(top).displayPath !== cwd) return { state: "unavailable" }
  verify()
  const records = (
    await git(
      cwd,
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "--ignore-submodules=all",
      "--untracked-files=all",
      "-z",
    )
  ).split("\0")
  let branch: string | undefined
  let oid: string | undefined
  let changes = 0
  for (let i = 0; i < records.length; i++) {
    const entry = records[i]
    if (!entry) continue
    if (entry.startsWith("# branch.head ")) branch = entry.slice(14)
    if (entry.startsWith("# branch.oid ")) oid = entry.slice(13)
    if (!entry.startsWith("#")) changes++
    if (entry.startsWith("2 ")) i++ // 이름이 바뀌기 전의 경로는 같은 변경이다.
  }
  if (!oid || !branch) return { state: "unavailable" }
  return { state: oid === "(initial)" ? "unborn" : "ready", branch, changes }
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
    const verify = () => this.require(projectId, workspaceId)
    const result = await status(displayPath, verify).catch(() => ({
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
