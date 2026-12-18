import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { expect, onTestFinished, test, vi } from "vitest"
import { openDatabase } from "../database"
import { Files } from "../files/controller"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import { Objects } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { profileSkills, projectSkills } from "./project-skills"

function stubHome(path: string) {
  vi.stubEnv("USERPROFILE", path)
  vi.stubEnv("HOME", path)
  vi.stubEnv("HOMEDRIVE", path.slice(0, 2))
  vi.stubEnv("HOMEPATH", path.slice(2))
}

function isolated() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-project-skills-")))
  stubHome(base)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const cwd = join(base, "한글 작업")
  const data = join(base, "data")
  mkdirSync(cwd)
  mkdirSync(data)
  const db = openDatabase(data)
  onTestFinished(() => {
    db.close()
    rmSync(base, { recursive: true, force: true })
  })
  return { base, cwd, data, db }
}

function setup() {
  const { base, cwd, data, db } = isolated()
  const projects = new Projects(db)
  const { projectId, workspaceId } = projects.accept(projects.candidate(cwd).candidateId)
  const helper = { path: join(base, "absent.exe"), sha256: "0".repeat(64) }
  const ctx: WorkspaceContext = {
    db,
    root: inspectRoot(cwd),
    objects: new Objects(data, helper),
    helper,
    repository: undefined,
    projectId,
    workspaceId,
    sessionId: null,
    generation: "skills",
    assertAccess: () => projects.require(projectId),
  }
  const skills = join(cwd, ".agents", "skills")
  function add(name: string, bytes: string | Buffer = "비공개 설명") {
    const dir = join(skills, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "SKILL.md"), bytes)
  }
  const profile = () =>
    profileSkills(ctx.root, db, () => {
      if (inspectRoot(cwd).identity !== ctx.root.identity) throw new DesktopError("stale")
    })
  return { base, cwd, ctx, skills, add, profile }
}

test("R12-AC1 프로젝트 없이 프로필의 직하 폴더만 확인하고 연결이 바뀌면 결과를 버린다", async () => {
  const { base, db } = isolated()
  const root = inspectRoot(base)
  let connected = true
  const query = () =>
    profileSkills(root, db, () => {
      if (!connected) throw new DesktopError("stale")
    })
  await expect(query()).resolves.toEqual({ names: [], hidden: 0 })
  for (const name of [
    ".agents/skills/my-skill",
    ".agents/skills/숨김",
    ".agents/skills/nested/other",
    ".agent/skills/single",
    ".omp/agent/skills/native",
  ]) {
    const dir = join(base, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "SKILL.md"), "---\nname: not-the-folder\n---\nprivate")
  }
  await expect(query()).resolves.toStrictEqual({ names: ["my-skill"], hidden: 1 })
  const pending = query()
  connected = false
  await expect(pending).rejects.toMatchObject({ code: "stale" })
})

function bindInspection(ctx: WorkspaceContext, base: string, channel: string) {
  const win = Object.assign(new EventEmitter(), { webContents: new EventEmitter() })
  const files = new Files(
    win as unknown as BrowserWindow,
    ctx.db,
    () => true,
    (_target, generation) => ({ ...ctx, generation }),
    () => ctx.helper,
    base,
  )
  const { projectId, workspaceId } = ctx
  let get: (() => Promise<unknown>) | undefined
  files.bind((op, run) => {
    if (op.channel !== channel) return
    get = () =>
      Promise.resolve(
        run(op.request.parse({ requestId: randomUUID(), input: { projectId, workspaceId } }).input),
      )
  })
  if (!get) throw Error(`missing ${channel} request`)
  return { get, win, files }
}

test("R12-AC5·7 선언 확인은 서버명·주소·명령 없이 현재 프로젝트의 건수만 반환한다", async () => {
  const { ctx, base, cwd } = setup()
  const { get, win, files } = bindInspection(ctx, base, "files:inspectMcp")
  await expect(get()).resolves.toBeNull()
  const folder = join(cwd, ".omp")
  mkdirSync(folder)
  await expect(get()).resolves.toBeNull()
  const path = join(folder, "mcp.json")
  writeFileSync(path, '{"mcpServers":{"private":{"command":"hidden","enabled":false}}}')
  for (const reset of [() => files.reset(), () => win.webContents.emit("did-start-navigation")]) {
    const reading = get()
    await expect(get()).rejects.toMatchObject({ code: "busy" })
    reset()
    await expect(reading).rejects.toMatchObject({ code: "stale" })
  }
  await expect(get()).resolves.toEqual({ stdio: 1, http: 0, sse: 0, invalid: 0, disabled: 1 })
  const pending = get()
  renameSync(path, `${path}.old`)
  writeFileSync(path, "{}")
  await expect(pending).rejects.toMatchObject({ code: "conflict" })
  writeFileSync(path, "{}".padEnd(256 * 1024))
  await expect(get()).resolves.toEqual({ stdio: 0, http: 0, sse: 0, invalid: 0, disabled: 0 })
  writeFileSync(path, "{}".padEnd(256 * 1024 + 1))
  await expect(get()).rejects.toMatchObject({ code: "unsupported" })
})

test("R12-AC5·7 MCP 파일의 홈·다중 링크·중첩 저장소·다른 작업 위치·정션을 거부한다", async () => {
  const { ctx, base, cwd } = setup()
  const { get } = bindInspection(ctx, base, "files:inspectMcp")
  const folder = join(cwd, ".omp")
  const path = join(folder, "mcp.json")
  const hidden = join(base, "outside")
  mkdirSync(folder)
  writeFileSync(hidden, "{}")
  linkSync(hidden, path)
  await expect(get()).rejects.toMatchObject({ code: "denied" })
  rmSync(path)
  writeFileSync(path, "{}")
  stubHome(cwd)
  await expect(get()).rejects.toMatchObject({ code: "denied" })
  stubHome(base)
  vi.stubEnv("PI_CODING_AGENT_DIR", folder)
  await expect(get()).rejects.toMatchObject({ code: "denied" })
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined)
  writeFileSync(join(folder, ".git"), "gitdir: private")
  await expect(get()).rejects.toMatchObject({ code: "denied" })
  rmSync(join(folder, ".git"))
  const projects = new Projects(ctx.db)
  projects.accept(projects.candidate(folder).candidateId)
  await expect(get()).rejects.toMatchObject({ code: "denied" })
  renameSync(folder, join(base, "elsewhere"))
  symlinkSync(join(base, "elsewhere"), folder, "junction")
  await expect(get()).rejects.toMatchObject({ code: "denied" })
})

test("R12-AC1 같은 위치 재선택·새로고침·프로세스 종료는 이전 확인을 무효화한다", async () => {
  const { ctx, base, add } = setup()
  add("first")
  const { get, win, files } = bindInspection(ctx, base, "files:skills")
  const first = get()
  await expect(get()).rejects.toMatchObject({ code: "busy" })
  files.reset()
  await expect(get()).rejects.toMatchObject({ code: "busy" })
  await expect(first).rejects.toMatchObject({ code: "stale" })
  for (const event of ["did-start-navigation", "render-process-gone"]) {
    const old = get()
    win.webContents.emit(event)
    await expect(old).rejects.toMatchObject({ code: "stale" })
    await expect(get()).resolves.toEqual({
      names: ["first"],
      hidden: 0,
      inspectionId: expect.any(String),
    })
  }
  const pending = get()
  win.emit("closed")
  await expect(pending).rejects.toMatchObject({ code: "stale" })
})
test("R12-AC1 한 단계의 문서만 확인하고 안전한 이름과 제외 수만 정렬해 돌려준다", async () => {
  const { ctx, skills, add } = setup()
  await expect(projectSkills(ctx)).resolves.toEqual({ names: [], hidden: 0 })
  for (const name of [
    "z-1",
    "a".repeat(64),
    "0",
    "-x",
    "x-",
    "x--y",
    "한 글",
    "Caps",
    "a".repeat(65),
  ])
    add(name)
  add("nested/other")
  mkdirSync(join(skills, "빈 폴더"))
  writeFileSync(join(skills, "SKILL.md"), "상위 문서")
  await expect(projectSkills(ctx)).resolves.toEqual({
    names: ["0", "a".repeat(64), "z-1"],
    hidden: 6,
  })
})

test("R12-AC1 문서 본문 읽기가 거부돼도 폴더 이름을 확인한다", async () => {
  const { ctx, skills, add, profile } = setup()
  add("metadata-only")
  const file = join(skills, "metadata-only", "SKILL.md")
  const acl = (...args: string[]) =>
    execFileSync(
      join(process.env.SystemRoot as string, "System32", "icacls.exe"),
      [file, ...args],
      {
        windowsHide: true,
      },
    )
  acl("/deny", "*S-1-1-0:(RD)")
  try {
    expect(() => readFileSync(file)).toThrow(/EACCES|EPERM/)
    await expect(projectSkills(ctx)).resolves.toEqual({ names: ["metadata-only"], hidden: 0 })
    await expect(profile()).resolves.toEqual({ names: ["metadata-only"], hidden: 0 })
  } finally {
    acl("/remove:d", "*S-1-1-0")
  }
})

test("R12-AC1 사용자 홈을 프로젝트로 선택해도 전역 폴더를 탐색하지 않는다", async () => {
  const { ctx, cwd, add } = setup()
  add("global")
  vi.stubEnv("USERPROFILE", cwd)
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "denied" })
})

test("R12-AC1 프로젝트 확인 전후 홈 환경이 모호하면 한도 초과와 구분해 거절한다", async () => {
  const { base, cwd, ctx, add } = setup()
  add("project-only")
  const pending = projectSkills(ctx)
  const { get } = bindInspection(ctx, base, "files:inspectMcp")
  vi.stubEnv("HOMEPATH", cwd.slice(2))
  await expect(pending).rejects.toMatchObject({ code: "profile" })
  await expect(get()).rejects.toMatchObject({ code: "profile" })
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "profile" })
  stubHome(base)
  await expect(projectSkills(ctx)).resolves.toEqual({ names: ["project-only"], hidden: 0 })
})

test("R12-AC1 홈의 정션 표기로도 프로젝트 확인에서 프로필 목록을 얻을 수 없다", async () => {
  const { ctx, base, cwd, add } = setup()
  add("profile-only")
  const alias = join(base, "home")
  symlinkSync(cwd, alias, "junction")
  const pending = projectSkills(ctx)
  stubHome(alias)
  await expect(pending).rejects.toMatchObject({ code: "denied" })
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "denied" })
})

test("R12-AC1 문서가 아닌 항목도 128개 한도에 포함하고 초과하면 부분 결과를 버린다", async () => {
  const { ctx, skills, add, profile } = setup()
  add("one")
  for (let i = 0; i < 127; i++) writeFileSync(join(skills, String(i)), "")
  await expect(projectSkills(ctx)).resolves.toEqual({ names: ["one"], hidden: 0 })
  writeFileSync(join(skills, "extra"), "")
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "unsupported" })
  await expect(profile()).rejects.toMatchObject({ code: "unsupported" })
})

test("R12-AC1 이름을 제외하는 문서도 256 KiB 및 전체 2 MiB 한도를 지킨다", async () => {
  const { ctx, add, profile } = setup()
  const limit = 256 * 1024
  add("hidden-name-", Buffer.alloc(limit + 1))
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "unsupported" })
  await expect(profile()).rejects.toMatchObject({ code: "unsupported" })
  const bytes = Buffer.alloc(limit)
  add("hidden-name-", bytes)
  for (let i = 0; i < 7; i++) add(String(i), bytes)
  await expect(projectSkills(ctx)).resolves.toEqual({
    names: ["0", "1", "2", "3", "4", "5", "6"],
    hidden: 1,
  })
  add("extra", "x")
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "unsupported" })
  await expect(profile()).rejects.toMatchObject({ code: "unsupported" })
})

test("R12-AC1 빈 목록도 확인 중 세대·신뢰·작업 위치가 달라지면 반환하지 않는다", async () => {
  const { ctx, skills } = setup()
  const absent = projectSkills(ctx)
  ctx.generation = "next"
  await expect(absent).rejects.toMatchObject({ code: "stale" })
  mkdirSync(skills, { recursive: true })
  const { workspaceId } = ctx
  const moved = projectSkills(ctx)
  ctx.workspaceId = "another"
  await expect(moved).rejects.toMatchObject({ code: "stale" })
  ctx.workspaceId = workspaceId
  const pending = projectSkills(ctx)
  ctx.db.exec("UPDATE projects SET trustedIdentity=NULL")
  await expect(pending).rejects.toMatchObject({ code: "denied" })
})

test("R12-AC1 조회 중 같은 경로에 새 Skills 폴더가 생기거나 루트가 달라지면 무효다", async () => {
  const { base, cwd, ctx, skills, add, profile } = setup()
  add("one")
  const pending = projectSkills(ctx)
  const personal = profile()
  renameSync(skills, join(base, "이전"))
  add("one")
  await Promise.all([
    expect(pending).rejects.toMatchObject({ code: "stale" }),
    expect(personal).rejects.toMatchObject({ code: "stale" }),
  ])
  const changed = projectSkills(ctx)
  utimesSync(cwd, 1000, 1000)
  await expect(changed).rejects.toMatchObject({ code: "stale" })
  renameSync(cwd, join(base, "교체"))
  mkdirSync(cwd)
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "denied" })
})

test("R12-AC1 문서 표기가 다르거나 확인 중 같은 크기로 바뀌면 결과를 버린다", async () => {
  const { ctx, skills, add } = setup()
  add("one", "0000")
  const file = join(skills, "one", "SKILL.md")
  const alias = join(skills, "one", "skill.md")
  renameSync(file, alias)
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "conflict" })
  renameSync(alias, file)
  const access = ctx.assertAccess
  let version = 0
  ctx.assertAccess = () => {
    access()
    writeFileSync(file, String(++version).padStart(4, "0"))
    utimesSync(file, version, version)
  }
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "stale" })
})

test("R12-AC1 어느 단계의 junction도 따라가지 않고 하드 링크 문서도 거부한다", async () => {
  const { base, cwd, ctx, skills, profile } = setup()
  const outside = join(base, "외부")
  mkdirSync(outside)
  const file = join(outside, "SKILL.md")
  writeFileSync(file, "외부 내용")
  for (const path of [join(cwd, ".agents"), skills, join(skills, "one")]) {
    symlinkSync(outside, path, "junction")
    await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "denied" })
    await expect(profile()).rejects.toMatchObject({ code: "denied" })
    rmSync(path, { recursive: true })
    mkdirSync(path)
  }
  linkSync(file, join(skills, "one", "SKILL.md"))
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "denied" })
  await expect(profile()).rejects.toMatchObject({ code: "denied" })
})

test("R12-AC1 중첩 저장소와 별도 등록된 작업 위치는 탐색하지 않는다", async () => {
  const { cwd, ctx, skills, add, profile } = setup()
  add("one")
  const nested = join(skills, "one")
  for (const path of [join(cwd, ".agents"), skills, nested]) {
    const git = join(path, ".git")
    writeFileSync(git, "gitdir: private")
    await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "denied" })
    await expect(profile()).rejects.toMatchObject({ code: "denied" })
    rmSync(git)
  }
  const projects = new Projects(ctx.db)
  projects.accept(projects.candidate(nested).candidateId)
  await expect(projectSkills(ctx)).rejects.toMatchObject({ code: "denied" })
  await expect(profile()).rejects.toMatchObject({ code: "denied" })
})

test("R12-AC1 Worktree에서 상위·Local 목록은 읽지 않고 연결이 사라지면 거부한다", async () => {
  const { base, ctx, add } = setup()
  add("local")
  const parent = join(base, ".agents", "skills", "parent")
  mkdirSync(parent, { recursive: true })
  writeFileSync(join(parent, "SKILL.md"), "상위")
  const branch = join(base, "branch")
  const item = join(branch, ".agents", "skills", "worktree")
  mkdirSync(item, { recursive: true })
  writeFileSync(join(item, "SKILL.md"), "작업 위치")
  const root = inspectRoot(branch)
  ctx.db
    .prepare(`INSERT INTO workspaces (id, projectId, kind, rootKey, displayPath, identity)
      VALUES ('branch', ?, 'worktree', ?, ?, ?)`)
    .run(ctx.projectId, root.rootKey, root.displayPath, root.identity)
  const current = { ...ctx, repository: ctx.root, root, workspaceId: "branch" }
  await expect(projectSkills(current)).resolves.toEqual({ names: ["worktree"], hidden: 0 })
  const pending = projectSkills(current)
  ctx.db.exec("UPDATE workspaces SET retiredAt=1 WHERE id='branch'")
  await expect(pending).rejects.toMatchObject({ code: "denied" })
})

test("R12-AC1 고정 폴더의 대체 표기는 미존재와 구분한다", async () => {
  const { cwd, ctx } = setup()
  const agents = join(cwd, ".agents")
  mkdirSync(agents)
  await expect(projectSkills(ctx)).resolves.toEqual({ names: [], hidden: 0 })
  mkdirSync(join(agents, "Skills"))
  await expect(projectSkills(ctx)).rejects.toMatchObject({
    code: expect.stringMatching(/^(denied|conflict)$/),
  })
  renameSync(agents, join(cwd, ".Agents"))
  await expect(projectSkills(ctx)).rejects.toMatchObject({
    code: expect.stringMatching(/^(denied|conflict)$/),
  })
})
