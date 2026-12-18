import { type BigIntStats, lstatSync } from "node:fs"
import { opendir } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { skillName } from "../../shared/files"
import { assertDocument, assertDocumentPath } from "../files/browse"
import { DesktopError } from "../ipc"
import { inspectRoot, type Root } from "../paths"
import { safeFile } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { profileHome } from "./profile"

const folder = ".agents/skills"

function observe(path: string) {
  function stamp(stat?: BigIntStats) {
    if (!stat) return
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}:${stat.nlink}:${stat.mode}`
  }
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  const version = stamp(stat)
  return {
    path,
    identity: stat && `${stat.dev}:${stat.ino}`,
    size: stat?.size ?? 0n,
    check() {
      if (stamp(lstatSync(path, { bigint: true, throwIfNoEntry: false })) !== version)
        throw new DesktopError("stale")
    },
  }
}

function failure(error: unknown): never {
  if (error instanceof DesktopError) throw error
  const code = (error as NodeJS.ErrnoException).code
  if (code === "EPERM" || code === "EACCES") throw new DesktopError("denied")
  throw new DesktopError("io")
}

export function profileSkills(root: Root, db: DatabaseSync, check: () => void) {
  const location = { root, db }
  return discover(root, (path) => {
    check()
    assertDocumentPath(location, path)
  }).catch(failure)
}

export async function projectSkills(
  ctx: WorkspaceContext,
  retain?: (path: string, verify: () => void) => void,
) {
  const { projectId, workspaceId, generation, root, repository } = ctx
  const rootIdentity = root.identity
  function denyHome() {
    for (const home of [process.env.USERPROFILE, process.env.HOME]) {
      if (home && !relative(home, root.displayPath)) throw new DesktopError("denied")
    }
    let home: string
    try {
      home = profileHome(process.env)
    } catch (error) {
      if (error instanceof DesktopError && error.code === "unsupported")
        throw new DesktopError("profile")
      throw error
    }
    if (inspectRoot(home).identity === rootIdentity) throw new DesktopError("denied")
  }
  denyHome()
  const result = await discover(
    root,
    (path) => {
      if (ctx.sessionId !== null) throw new DesktopError("denied")
      if (
        ctx.projectId !== projectId ||
        ctx.workspaceId !== workspaceId ||
        ctx.generation !== generation ||
        ctx.root !== root ||
        ctx.root.identity !== rootIdentity ||
        ctx.repository !== repository
      )
        throw new DesktopError("stale")
      assertDocument(ctx, path)
    },
    (path, verify) =>
      retain?.(path, () => {
        denyHome()
        verify()
      }),
  ).catch(failure)
  denyHome()
  return result
}

async function discover(
  root: Root,
  authorize: (path: string) => void,
  retain?: (path: string, verify: () => void) => void,
) {
  const names: string[] = []
  let hidden = 0
  authorize(".agents")
  const base = observe(root.displayPath)
  if (base.identity !== root.identity) throw new DesktopError("stale")
  const agents = observe(join(root.displayPath, ".agents"))
  if (agents.identity) authorize(folder)
  const skills = agents.identity ? observe(join(root.displayPath, folder)) : undefined
  const scope = skills?.identity ? `${folder}/SKILL.md` : skills ? folder : ".agents"

  function check(path = scope) {
    authorize(path)
    base.check()
    agents.check()
    skills?.check()
  }

  check()
  if ((await exact(agents.path)) !== !!agents.identity) throw new DesktopError("stale")
  check()
  if (!skills) return { names, hidden }
  if ((await exact(skills.path)) !== !!skills.identity) throw new DesktopError("stale")
  check()
  if (!skills.identity) return { names, hidden }
  const directories = new Set<string>()
  let count = 0
  for await (const entry of await opendir(skills.path)) {
    if (++count > 128) throw new DesktopError("unsupported")
    if (entry.name.toLowerCase() === ".git") throw new DesktopError("denied")
    if (entry.isFile()) continue
    if (!entry.isDirectory()) throw new DesktopError("denied")
    if (directories.has(entry.name)) throw new DesktopError("conflict")
    directories.add(entry.name)
  }
  check()

  let total = 0n
  const checks: (() => void)[] = []
  for (const name of directories) {
    const path = `${folder}/${name}/SKILL.md`
    check(path)
    const dir = observe(join(skills.path, name))
    if (!dir.identity) throw new DesktopError("stale")
    const file = observe(join(dir.path, "SKILL.md"))
    const verify = () => {
      check(path)
      dir.check()
      file.check()
    }
    const listed = await exact(file.path)
    verify()
    if (listed !== !!file.identity) throw new DesktopError("stale")
    const { parentIdentity } = await safeFile(root, path)
    verify()
    if (parentIdentity !== dir.identity) throw new DesktopError("stale")
    checks.push(verify)
    if (!listed) continue
    total += file.size
    if (file.size > 256n * 1024n || total > 2n * 1024n * 1024n)
      throw new DesktopError("unsupported")
    if (skillName.test(name)) {
      names.push(name)
      retain?.(path, verify)
    } else hidden++
  }
  for (const verify of checks) verify()
  check()
  return { names: names.sort(), hidden }
}

async function exact(path: string) {
  const target = basename(path)
  const key = target.toLowerCase()
  let found = false
  for await (const { name } of await opendir(dirname(path))) {
    const actual = name.toLowerCase()
    if (actual === ".git" && target !== ".agents") throw new DesktopError("denied")
    if (actual !== key) continue
    if (name !== target || found) throw new DesktopError("conflict")
    found = true
  }
  return found
}
