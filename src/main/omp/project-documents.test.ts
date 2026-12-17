import { hash } from "node:crypto"
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { expect, onTestFinished, test, vi } from "vitest"
import { openDatabase } from "../database"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import { Objects } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { captureProjectDocuments } from "./project-documents"
import { previewProjectTemplates } from "./project-templates"

function setup() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-project-documents-")))
  const cwd = join(base, "한글 작업")
  const data = join(base, "data")
  mkdirSync(cwd)
  mkdirSync(data)
  const db = openDatabase(data)
  onTestFinished(() => {
    db.close()
    rmSync(base, { recursive: true, force: true })
  })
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
    generation: "rules",
    assertAccess: () => projects.require(projectId),
  }
  return { base, cwd, projects, ctx }
}

test("R12-AC8·9 루트 원문과 정체를 보존하고 없는 문서만 생성 후보로 구분한다", async () => {
  const { cwd, ctx } = setup()
  const path = join(cwd, "AGENTS.md")
  const bytes = Buffer.from("\ufeff규칙\r\n")
  writeFileSync(path, bytes)
  writeFileSync(join(cwd, "WORKLOG.md"), "")
  mkdirSync(join(cwd, "하위"))
  writeFileSync(join(cwd, "하위", "HANDOFF.md"), "다른 문서")
  const stat = lstatSync(path, { bigint: true })
  const { documents } = await captureProjectDocuments(ctx)
  expect(documents["AGENTS.md"]).toEqual({
    kind: "present",
    document: { name: "AGENTS.md", bytes },
    evidence: {
      parentIdentity: ctx.root.identity,
      before: {
        exists: true,
        identity: `${stat.dev}:${stat.ino}`,
        mode: Number(stat.mode),
        size: bytes.length,
        sha256: hash("sha256", bytes),
      },
    },
  })
  expect(documents["WORKLOG.md"]).toMatchObject({
    kind: "present",
    document: { bytes: Buffer.alloc(0) },
  })
  expect(documents["DOCUMENTATION.md"]).toEqual({ kind: "missing", document: null })
  const handoff = documents["HANDOFF.md"]
  expect(handoff.kind).toBe("missing")
  if (handoff.kind !== "missing") throw new Error("missing")
  expect(previewProjectTemplates("ko", "HANDOFF.md", handoff.document, ["handoff"]).kind).toBe(
    "create",
  )
  expect(readFileSync(path)).toEqual(bytes)
  expect(readdirSync(cwd).sort()).toEqual(["AGENTS.md", "WORKLOG.md", "하위"])
  expect(readdirSync(ctx.objects.directory)).toEqual([])
})

test("R12-AC9 표기만 다른 이름은 실제 이름을 남기고 원문이나 생성 후보로 내주지 않는다", async () => {
  const { cwd, ctx } = setup()
  writeFileSync(join(cwd, "agents.md"), "기존 규칙")
  const { documents } = await captureProjectDocuments(ctx)
  expect(documents["AGENTS.md"]).toEqual({ kind: "name", actual: ["agents.md"] })
  expect(documents["WORKLOG.md"].kind).toBe("missing")
})

test("R12-AC9 표기가 겹치면 두 원문 모두 선택하지 않는다", async ({ skip }) => {
  const { cwd, ctx } = setup()
  writeFileSync(join(cwd, "AGENTS.md"), "첫째")
  try {
    writeFileSync(join(cwd, "agents.md"), "둘째", { flag: "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return skip("대소문자 구분 불가")
    throw error
  }
  const { documents } = await captureProjectDocuments(ctx)
  expect(documents["AGENTS.md"]).toEqual({ kind: "name", actual: ["AGENTS.md", "agents.md"] })
})

test("R12-AC8·9 연결과 한도 초과는 그 문서만 확인 불가로 남긴다", async () => {
  const { base, cwd, ctx } = setup()
  const outside = join(base, "외부")
  mkdirSync(outside)
  const file = join(outside, "비공개")
  writeFileSync(file, "외부 규칙")
  symlinkSync(outside, join(cwd, "AGENTS.md"), "junction")
  linkSync(file, join(cwd, "WORKLOG.md"))
  writeFileSync(join(cwd, "DOCUMENTATION.md"), Buffer.alloc(1024 * 1024 + 1))
  writeFileSync(join(cwd, "HANDOFF.md"), "정상")
  const { documents } = await captureProjectDocuments(ctx)
  expect(documents["AGENTS.md"]).toEqual({ kind: "unreadable", reason: "denied" })
  expect(documents["WORKLOG.md"]).toEqual({ kind: "unreadable", reason: "denied" })
  expect(documents["DOCUMENTATION.md"]).toEqual({ kind: "unreadable", reason: "unsupported" })
  expect(documents["HANDOFF.md"]).toMatchObject({ document: { bytes: Buffer.from("정상") } })
})

test("R12-AC8 파일 심볼릭 링크로 외부 원문을 읽지 않는다", async ({ skip }) => {
  const { base, cwd, ctx } = setup()
  const outside = join(base, "외부.md")
  writeFileSync(outside, "외부 규칙")
  try {
    symlinkSync(outside, join(cwd, "AGENTS.md"), "file")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return skip("파일 링크 권한 없음")
    throw error
  }
  const { documents } = await captureProjectDocuments(ctx)
  expect(documents["AGENTS.md"]).toEqual({ kind: "unreadable", reason: "denied" })
})

test("R12-AC8 Local 대신 현재 Worktree의 문서만 읽고 연결이 사라지면 거부한다", async () => {
  const { base, cwd, ctx } = setup()
  const worktree = join(base, "별도 작업")
  mkdirSync(worktree)
  writeFileSync(join(cwd, "AGENTS.md"), "Local")
  writeFileSync(join(cwd, "WORKLOG.md"), "Local 기록")
  writeFileSync(join(worktree, "AGENTS.md"), "Worktree")
  const root = inspectRoot(worktree)
  ctx.db
    .prepare(`INSERT INTO workspaces (id, projectId, kind, rootKey, displayPath, identity)
      VALUES ('branch', ?, 'worktree', ?, ?, ?)`)
    .run(ctx.projectId, root.rootKey, root.displayPath, root.identity)
  const branch = { ...ctx, repository: ctx.root, root, workspaceId: "branch" }
  const { documents } = await captureProjectDocuments(branch)
  expect(documents["AGENTS.md"]).toMatchObject({
    document: { bytes: Buffer.from("Worktree") },
    evidence: { parentIdentity: root.identity },
  })
  expect(documents["WORKLOG.md"].kind).toBe("missing")
  const pending = captureProjectDocuments(branch)
  ctx.db.exec("UPDATE workspaces SET retiredAt=1 WHERE id='branch'")
  await expect(pending).rejects.toThrow("denied")
})

test("R12-AC8 데이터 폴더가 겹치거나 신뢰가 철회되면 결과 전체를 거부한다", async () => {
  const { base, projects, ctx } = setup()
  const { projectId, workspaceId } = projects.accept(projects.candidate(base).candidateId)
  const overlapping = {
    ...ctx,
    projectId,
    workspaceId,
    root: inspectRoot(base),
    assertAccess: () => projects.require(projectId),
  }
  await expect(captureProjectDocuments(overlapping)).rejects.toThrow("denied")
  const pending = captureProjectDocuments(ctx)
  ctx.db.exec("UPDATE projects SET trustedIdentity=NULL")
  await expect(pending).rejects.toThrow("denied")
})

test("R12-AC10 같은 경로의 새 루트나 바뀐 작업 세대에 이전 결과를 넘기지 않는다", async () => {
  const { base, cwd, ctx } = setup()
  const pending = captureProjectDocuments(ctx)
  ctx.generation = "next"
  await expect(pending).rejects.toThrow("stale")
  renameSync(cwd, join(base, "원본"))
  mkdirSync(cwd)
  writeFileSync(join(cwd, "AGENTS.md"), "교체")
  await expect(captureProjectDocuments(ctx)).rejects.toThrow("denied")
})

test("R12-AC10 확인 중 원문이 같은 크기로 편집되면 네 문서의 결과를 모두 버린다", async () => {
  const { cwd, ctx } = setup()
  const file = join(cwd, "AGENTS.md")
  writeFileSync(file, "0000")
  const access = ctx.assertAccess
  let version = 0
  ctx.assertAccess = () => {
    access()
    writeFileSync(file, String(++version).padStart(4, "0"))
  }
  await expect(captureProjectDocuments(ctx)).rejects.toThrow("stale")
})

test("R12-AC10 루트 목록 확인 중 같은 바이트의 새 파일로 교체해도 무효다", async () => {
  const { base, cwd, ctx } = setup()
  const file = join(cwd, "HANDOFF.md")
  writeFileSync(file, "동일")
  const pending = captureProjectDocuments(ctx)
  renameSync(file, join(base, "이전"))
  writeFileSync(file, "동일")
  await expect(pending).rejects.toThrow("stale")
})

test("R12-AC10 네 문서가 그대로여도 목록 확인 중 루트 시각이 달라지면 무효다", async () => {
  const { cwd, ctx } = setup()
  const pending = captureProjectDocuments(ctx)
  utimesSync(cwd, 1000, 1000)
  await expect(pending).rejects.toThrow("stale")
})

test("R12-AC8 별도 규칙·설정 이름은 루트에서만 보고 연결 대상 원문 대신 재확인을 안내한다", async () => {
  const { base, cwd, ctx } = setup()
  vi.stubEnv("PI_CONFIG_DIR", ".rules")
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const outside = join(base, "별도")
  mkdirSync(outside)
  writeFileSync(join(outside, "AGENTS.md"), "별도 규칙")
  mkdirSync(join(cwd, "하위"))
  mkdirSync(join(cwd, "하위", ".omp"))
  expect((await captureProjectDocuments(ctx)).warning).toBeNull()
  for (const name of [".OMP", ".Pi", "claude.MD", ".Rules"]) {
    const path = join(cwd, name)
    if (name === "claude.MD") writeFileSync(path, "별도 규칙")
    else symlinkSync(outside, path, "junction")
    const { documents, warning } = await captureProjectDocuments(ctx)
    expect(warning).toBe("적용 여부 재확인 필요")
    expect(documents["AGENTS.md"]).toEqual({ kind: "missing", document: null })
    rmSync(path, { recursive: true })
  }
})
