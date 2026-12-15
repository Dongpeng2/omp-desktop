import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { expect, onTestFinished, test, vi } from "vitest"
import { openDatabase } from "./database"
import { Projects } from "./projects"
import { Worktrees } from "./worktrees"

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
      },
    },
  ).trimEnd()
}

function setup() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-worktree-")))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, "한글 Project")
  mkdirSync(root)
  const db = openDatabase(dir)
  onTestFinished(() => db.close())
  const projects = new Projects(db)
  const project = projects.accept(projects.candidate(root).candidateId)
  const trees = new Worktrees(db, projects)
  return { dir, root, db, projects, trees, ...project }
}

function commit(root: string) {
  writeFileSync(join(root, "file"), "initial")
  git(root, "add", "file")
  git(root, "commit", "-qm", "initial")
  return git(root, "rev-parse", "HEAD")
}

test("R03-AC1 Git 상태와 무관하게 신뢰한 Local에서만 열고 현재 브랜치와 변경 파일 수를 구분한다", async () => {
  const { trees, projects, projectId, workspaceId, root, revision } = setup()
  const status = () => trees.status(projectId, workspaceId)
  expect(await status()).toEqual({ state: "local" })
  expect(trees.require(projectId, workspaceId)).toEqual({
    projectId,
    workspaceId,
    kind: "local",
    displayPath: root,
  })
  git(root, "init", "-q", "-b", "main")
  expect(await status()).toEqual({ state: "unborn", branch: "main", changes: 0 })
  commit(root)
  writeFileSync(join(root, "file"), "edited")
  mkdirSync(join(root, "untracked"))
  for (const name of ["x", "y"]) writeFileSync(join(root, "untracked", name), "new")
  vi.stubEnv("GIT_DIR", join(root, "wrong"))
  vi.stubEnv("GIT_CONFIG_COUNT", "1")
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  expect(await status()).toEqual({ state: "ready", branch: "main", changes: 3 })
  writeFileSync(join(root, ".git", "HEAD"), "invalid")
  expect(await status()).toEqual({ state: "unavailable" })
  expect(trees.require(projectId, workspaceId).kind).toBe("local")
  projects.revoke(projectId, revision)
  await expect(status()).rejects.toThrow("denied")
})

function repository() {
  const fixture = setup()
  git(fixture.root, "init", "-q", "-b", "main")
  return { ...fixture, oid: commit(fixture.root) }
}

test("R03-AC2 R09-AC4 승인한 커밋에서 독립 브랜치와 작업 폴더를 열고 원본 파일·인덱스를 유지한다", async () => {
  const { trees, projects, projectId, root, dir, oid } = repository()
  const file = join(root, "file")
  writeFileSync(file, "staged")
  git(root, "add", "file")
  writeFileSync(file, "unstaged")
  const index = join(root, ".git", "index")
  const before = readFileSync(index)
  const hooks = join(root, ".git", "hooks")
  mkdirSync(hooks, { recursive: true })
  writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\necho checkout > hook-ran\n", {
    mode: 0o755,
  })
  let target = ""
  const branch = "feature/검증"
  const created = await trees.create(projectId, branch, async (path, start) => {
    expect(start).toBe(oid)
    expect(dirname(path)).toBe(dir)
    expect(existsSync(path)).toBe(false)
    target = path
  })
  expect(created).toEqual({
    projectId,
    workspaceId: expect.any(String),
    kind: "worktree",
    displayPath: target,
  })
  expect(trees.require(projectId, created.workspaceId)).toEqual(created)
  expect(git(target, "rev-parse", "HEAD")).toBe(oid)
  expect(git(target, "branch", "--show-current")).toBe(branch)
  expect(readFileSync(join(target, "file"), "utf8")).toBe("initial")
  expect(existsSync(join(target, "hook-ran"))).toBe(false)
  writeFileSync(join(target, "file"), "worktree")
  git(target, "add", "file")
  expect(await trees.status(projectId, created.workspaceId)).toEqual({
    state: "ready",
    branch,
    changes: 1,
  })
  expect(readFileSync(file, "utf8")).toBe("unstaged")
  expect(readFileSync(index)).toEqual(before)
  expect(git(root, "branch", "--show-current")).toBe("main")
  const another = join(dir, "other")
  mkdirSync(another)
  const { projectId: other } = projects.accept(projects.candidate(another).candidateId)
  expect(() => trees.require(other, created.workspaceId)).toThrow("denied")
})

test("R03-AC2 새 브랜치만 확인하고 취소·승인 중 대상 경로 선점·HEAD 변경·신뢰 철회 시 쓰지 않는다", async () => {
  const { trees, projects, projectId, root, revision } = repository()
  const cancel = vi.fn(async () => {
    throw new Error("cancelled")
  })
  for (const branch of ["--force", "bad..branch", "@{-1}", "a\nb"]) {
    await expect(trees.create(projectId, branch, cancel)).rejects.toThrow("invalid")
  }
  await expect(trees.create(projectId, "main", cancel)).rejects.toThrow("conflict")
  expect(cancel).not.toHaveBeenCalled()
  await expect(trees.create(projectId, "cancel", cancel)).rejects.toThrow("cancelled")
  expect(cancel).toHaveBeenCalledOnce()
  let taken = ""
  await expect(
    trees.create(projectId, "taken", async (path) => {
      taken = path
      mkdirSync(path)
    }),
  ).rejects.toThrow("conflict")
  expect(existsSync(taken)).toBe(true)
  expect(existsSync(join(taken, ".git"))).toBe(false)
  await expect(
    trees.create(projectId, "moved", async () => {
      git(root, "commit", "--allow-empty", "-qm", "moved")
    }),
  ).rejects.toThrow("stale")
  await expect(
    trees.create(projectId, "revoked", async () => {
      projects.revoke(projectId, revision)
    }),
  ).rejects.toThrow("denied")
  expect(git(root, "branch", "--format=%(refname:short)")).toBe("main")
}, 15000)

test("R03-AC2 등록 중단 후 실제 Worktree를 보존하고 재시작·재승인과 경로·브랜치·커밋 대조 후에만 연결한다", async () => {
  const { trees, db, dir, root, projectId, oid } = repository()
  db.exec(`CREATE TEMP TRIGGER interrupt BEFORE DELETE ON worktreeIntents
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`)
  const branch = "recover"
  let target = ""
  await expect(
    trees.create(projectId, branch, async (path) => {
      target = path
    }),
  ).rejects.toThrow("interrupted")
  expect(git(target, "rev-parse", "HEAD")).toBe(oid)
  writeFileSync(join(target, "file"), "unsaved work")
  using restored = openDatabase(dir)
  const projects = new Projects(restored)
  const restarted = new Worktrees(restored, projects)
  const [item] = restarted.pending(projectId)
  expect(item).toEqual({ id: expect.any(String), projectId, displayPath: target, branch, oid })
  if (!item) throw new Error("Missing intent")
  const { id } = item
  const cancel = vi.fn(async () => {
    throw new Error("cancelled")
  })
  await expect(restarted.recover(projectId, id, cancel)).rejects.toThrow("cancelled")
  expect(cancel).toHaveBeenCalledWith(target, branch, oid)
  await expect(
    restarted.recover(projectId, id, async () => {
      git(target, "switch", "-qc", "unrelated")
    }),
  ).rejects.toThrow("stale")
  expect(restarted.pending(projectId)).toEqual([item])
  git(target, "switch", "-q", branch)
  git(root, "commit", "--allow-empty", "-qm", "newer")
  const approve = vi.fn(async () => {})
  const recovered = await restarted.recover(projectId, id, approve)
  expect(approve).toHaveBeenCalledWith(target, branch, oid)
  expect(recovered).toMatchObject({ kind: "worktree", displayPath: target, projectId })
  expect(restarted.pending(projectId)).toEqual([])
  await expect(restarted.recover(projectId, id, approve)).rejects.toThrow("notFound")
  expect(readFileSync(join(target, "file"), "utf8")).toBe("unsaved work")
  expect(git(root, "branch", "--show-current")).toBe("main")
  expect(restarted.require(projectId, recovered.workspaceId)).toEqual(recovered)
  renameSync(target, join(dir, "moved"))
  mkdirSync(target)
  expect(() => restarted.require(projectId, recovered.workspaceId)).toThrow("denied")
}, 15000)

test("R03-AC2 경로와 저장소만 같은 미등록 관리 경로로 바뀌면 Worktree 재개를 거절한다", async () => {
  const { trees, root, projectId } = repository()
  const { displayPath, workspaceId } = await trees.create(projectId, "move", async () => {})
  const admin = git(displayPath, "rev-parse", "--absolute-git-dir")
  const orphan = join(root, ".git", "other", "orphan")
  mkdirSync(dirname(orphan))
  renameSync(admin, orphan)
  renameSync(join(displayPath, ".git"), join(displayPath, "previous"))
  writeFileSync(join(displayPath, ".git"), `gitdir: ${orphan}\n`)
  expect(git(displayPath, "branch", "--show-current")).toBe("move")
  expect(git(root, "worktree", "list", "--porcelain")).not.toContain("branch refs/heads/move")
  expect(() => trees.require(projectId, workspaceId)).toThrow("denied")
})

test("R03-AC2 Git 쓰기 실패 시 원본·다른 작업의 잠금과 승인 기록을 보존하고 자동 재생성하지 않는다", async () => {
  const { trees, root, projectId, workspaceId, oid } = repository()
  const lock = join(root, ".git", "refs", "heads", "blocked.lock")
  writeFileSync(lock, "someone else")
  let target = ""
  await expect(
    trees.create(projectId, "blocked", async (path) => {
      target = path
    }),
  ).rejects.toMatchObject({ code: "io" })
  const pending = trees.pending(projectId)
  expect(pending).toEqual([
    { id: expect.any(String), projectId, displayPath: target, branch: "blocked", oid },
  ])
  const [item] = pending
  if (!item) throw new Error("Missing intent")
  const confirm = vi.fn(async () => {})
  await expect(trees.recover(projectId, item.id, confirm)).rejects.toThrow()
  expect(confirm).not.toHaveBeenCalled()
  expect(trees.pending(projectId)).toEqual(pending)
  expect(readFileSync(lock, "utf8")).toBe("someone else")
  expect(git(root, "branch", "--format=%(refname:short)")).toBe("main")
  expect(trees.require(projectId, workspaceId).displayPath).toBe(root)
})

test("R03-AC1 일반 복제 설정과 분리 HEAD에서는 확인한 변경 없음과 조회 실패를 구분한다", async () => {
  const { trees, root, projectId, workspaceId } = repository()
  const status = () => trees.status(projectId, workspaceId)
  git(root, "config", "remote.origin.url", "synthetic")
  git(root, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
  git(root, "config", "branch.main.remote", "origin")
  git(root, "config", "branch.main.merge", "refs/heads/main")
  expect(await status()).toEqual({ state: "ready", branch: "main", changes: 0 })
  git(root, "switch", "-q", "--detach")
  expect(await status()).toEqual({ state: "ready", branch: "(detached)", changes: 0 })
  git(root, "config", "include.path", "unused")
  expect(await status()).toEqual({ state: "ready", branch: "(detached)" })
})

test("R09-AC1 신뢰한 프로젝트도 상태 조회로 clean 필터를 실행하지 않고 확인한 브랜치만 반환한다", async () => {
  const { trees, root, projectId, workspaceId } = repository()
  git(root, "config", "filter.fixture.clean", "echo ran > filtered; cat")
  writeFileSync(join(root, ".gitattributes"), "file filter=fixture\n")
  writeFileSync(join(root, "file"), "changed")
  utimesSync(join(root, "file"), 1000, 1000)
  const result = await trees.status(projectId, workspaceId)
  expect(existsSync(join(root, "filtered"))).toBe(false)
  expect(result).toEqual({ state: "ready", branch: "main" })
})

test("R09-AC1 연결 Worktree에서 includeIf 필터를 실행하지 않고 packed 브랜치를 확인한다", async () => {
  const { trees, root, projectId } = repository()
  const branch = "feature/review"
  const { workspaceId, displayPath } = await trees.create(projectId, branch, async () => {})
  git(root, "pack-refs", "--all")
  writeFileSync(
    join(root, ".git", "local-config"),
    '[filter "fixture"]\n clean = echo ran > filtered && cat\n',
  )
  git(root, "config", `includeIf.onbranch:${branch}.path`, "local-config")
  writeFileSync(join(displayPath, ".gitattributes"), "file filter=fixture\n")
  writeFileSync(join(displayPath, "file"), "changed")
  utimesSync(join(displayPath, "file"), 1000, 1000)
  git(displayPath, "status", "--short")
  expect(existsSync(join(displayPath, "filtered"))).toBe(true)
  rmSync(join(displayPath, "filtered"))
  const result = await trees.status(projectId, workspaceId)
  expect(existsSync(join(displayPath, "filtered"))).toBe(false)
  expect(result).toEqual({ state: "ready", branch })
})

test("R09-AC1 현재 폴더가 작업 트리가 아닌 설정이면 다른 위치의 브랜치나 변경 수를 쓰지 않는다", async () => {
  const { trees, root, projectId, workspaceId } = repository()
  const config = join(root, ".git", "config")
  const original = readFileSync(config, "utf8")
  for (const setting of ["bare = true", "worktree = ../.."]) {
    writeFileSync(config, `${original}\n[core]\n ${setting}\n`)
    expect(await trees.status(projectId, workspaceId)).toEqual({ state: "unavailable" })
  }
})

test("R09-AC1 설정이나 브랜치가 조회 중 교체되면 필터를 실행하거나 이전 상태를 반환하지 않는다", async () => {
  const { trees, root, projectId, workspaceId } = repository()
  const config = join(root, ".git", "config")
  const original = readFileSync(config, "utf8")
  writeFileSync(join(root, ".gitattributes"), "file filter=fixture\n")
  writeFileSync(join(root, "file"), "changed")
  utimesSync(join(root, "file"), 1000, 1000)
  const result = trees.status(projectId, workspaceId)
  writeFileSync(config, `${original}\n[filter "fixture"]\n clean = echo ran > filtered && cat\n`)
  expect(await result).toEqual({ state: "unavailable" })
  expect(existsSync(join(root, "filtered"))).toBe(false)
  const pending = trees.status(projectId, workspaceId)
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/other\n")
  expect(await pending).toEqual({ state: "unavailable" })
})

test("R03-AC1 Git 조회 도중 신뢰가 철회되면 후속 상태 조회로 프로젝트 필터를 실행하지 않는다", async () => {
  const { trees, projects, root, projectId, workspaceId, revision } = repository()
  git(root, "config", "filter.fixture.clean", "echo ran > filtered; cat")
  writeFileSync(join(root, ".gitattributes"), "file filter=fixture\n")
  writeFileSync(join(root, "file"), "changed")
  utimesSync(join(root, "file"), 1000, 1000)
  git(root, "status", "--short")
  expect(existsSync(join(root, "filtered"))).toBe(true)
  rmSync(join(root, "filtered"))
  const result = trees.status(projectId, workspaceId)
  projects.revoke(projectId, revision)
  await expect(result).rejects.toThrow("denied")
  expect(existsSync(join(root, "filtered"))).toBe(false)
})
