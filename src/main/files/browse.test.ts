import { randomUUID } from "node:crypto"
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import { Objects } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { listFolder, searchFiles } from "./browse"

function setup() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-browse-")))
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
  const project = projects.accept(projects.candidate(cwd).candidateId)
  // 열람에는 보호 도우미 실행 권한이 없다.
  const helper = { path: join(base, "absent.exe"), sha256: "0".repeat(64) }
  const ctx: WorkspaceContext = {
    db,
    root: inspectRoot(cwd),
    objects: new Objects(data, helper),
    helper,
    repository: undefined,
    projectId: project.projectId,
    workspaceId: project.workspaceId,
    sessionId: null,
    generation: "editor",
    assertAccess: () => projects.require(project.projectId),
  }
  return { base, cwd, projects, ctx }
}

test("R08-AC1 대화 없이 지정한 폴더의 바로 아래 파일과 폴더만 상대 경로로 연다", async () => {
  const { cwd, ctx } = setup()
  mkdirSync(join(cwd, "문서"))
  writeFileSync(join(cwd, "문서", "예제.md"), "내용")
  writeFileSync(join(cwd, "빈 파일"), "")
  const { items } = await listFolder(ctx, "")
  expect(items.sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
    { path: "문서", directory: true },
    { path: "빈 파일", directory: false },
  ])
  expect((await listFolder(ctx, "문서")).items).toEqual([
    { path: "문서/예제.md", directory: false },
  ])
})

test("R08-AC1 보호 경로·다른 작업 폴더·저장소·링크를 숨기고 직접 진입도 거부한다", async () => {
  const { base, cwd, ctx, projects } = setup()
  const outside = join(base, "외부")
  mkdirSync(outside)
  writeFileSync(join(outside, "외부.txt"), "비공개")
  symlinkSync(outside, join(cwd, "연결"), "junction")
  linkSync(join(outside, "외부.txt"), join(cwd, "다중링크"))
  for (const folder of [".git", ".omp", ".pi", "저장소", "프로젝트"]) {
    mkdirSync(join(cwd, folder))
    writeFileSync(join(cwd, folder, "원본"), "비공개")
  }
  projects.accept(projects.candidate(join(cwd, "프로젝트")).candidateId)
  writeFileSync(join(cwd, "저장소", ".git"), "gitdir: ../.git")
  for (const suffix of ["held", "stage"])
    writeFileSync(join(cwd, `.omp-desktop-${randomUUID()}.${suffix}`), "비공개")
  writeFileSync(join(cwd, "공개"), "예제")
  expect(await listFolder(ctx, "")).toMatchObject({
    items: [{ path: "공개", directory: false }],
    skipped: 9,
  })
  expect(await searchFiles(ctx, "비공개")).toMatchObject({ items: [], skipped: 9 })
  for (const folder of [".git", ".omp", ".pi", "저장소", "연결", "프로젝트", "공개"])
    await expect(listFolder(ctx, folder)).rejects.toThrow("denied")
  for (const folder of ["../외부", outside, "a\\b", "c:/", "공개:ads", "LPT¹.txt", "a\u0000"])
    await expect(listFolder(ctx, folder)).rejects.toThrow("invalid")
  await expect(listFolder(ctx, "사라짐")).rejects.toThrow("notFound")
})

test("R08-AC1 파일명과 UTF-8 본문의 실제 일치 위치만 반환하고 미지원·생략을 구별한다", async () => {
  const { cwd, ctx } = setup()
  mkdirSync(join(cwd, "문서"))
  mkdirSync(join(cwd, ".git"))
  writeFileSync(join(cwd, ".git", "찾기.txt"), "찾기.")
  writeFileSync(join(cwd, "문서", "찾기.md"), "")
  writeFileSync(join(cwd, "문서", "예제"), "\uFEFF첫 줄\r\n둘\r𝄞 찾기. 뒤\n찾기.")
  writeFileSync(join(cwd, "큰파일"), Buffer.alloc(2 ** 21, 65))
  writeFileSync(join(cwd, "찾기.bin"), Buffer.from([0, 2]))
  writeFileSync(join(cwd, "손상"), Buffer.from([0xc0, 0xaf]))
  writeFileSync(join(cwd, "다른파일"), "찾기X")
  const result = await searchFiles(ctx, "찾기.")
  expect(result).toMatchObject({ skipped: 1, unsupported: 3, truncated: false })
  expect(result.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: "문서/찾기.md" }),
      expect.objectContaining({ path: "찾기.bin" }),
      expect.objectContaining({ path: "문서/예제", text: "찾기.", line: 3, column: 4 }),
      expect.objectContaining({ path: "문서/예제", text: "찾기.", line: 4, column: 1 }),
    ]),
  )
  expect(result.items).toHaveLength(4)
  expect((await searchFiles(ctx, "없는 검색어")).items).toEqual([])
  expect(readdirSync(ctx.objects.directory)).toEqual([])
  for (const query of ["", "줄\n바꿈", "\ud800", "a".repeat(4097)])
    await expect(searchFiles(ctx, query)).rejects.toThrow("invalid")
})

test("R08-AC1 진행 중 취소·신뢰 철회·폴더 교체 후에는 이전 결과도 돌려주지 않는다", async () => {
  const { cwd, ctx } = setup()
  const child = join(cwd, "문서")
  mkdirSync(child)
  writeFileSync(join(child, "파일"), "원본")
  const controller = new AbortController()
  const pending = searchFiles(ctx, "원본", controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow("cancelled")
  await expect(listFolder(ctx, "", undefined, controller.signal)).rejects.toThrow("cancelled")
  const access = ctx.assertAccess
  let replace = false
  ctx.assertAccess = () => {
    access()
    if (replace) {
      replace = false
      renameSync(child, join(cwd, "기존"))
      mkdirSync(child)
    }
  }
  const listing = listFolder(ctx, "문서")
  replace = true
  await expect(listing).rejects.toThrow("stale")
  const searching = searchFiles(ctx, "원본")
  ctx.db.exec("UPDATE projects SET trustedIdentity=NULL")
  await expect(searching).rejects.toThrow("denied")
  await expect(listFolder(ctx, "")).rejects.toThrow("denied")
})

test("R08-AC1 트리와 검색의 다음 페이지가 중복·누락 없이 이어지고 바뀐 기준은 거부한다", async () => {
  const { cwd, ctx } = setup()
  const folder = join(cwd, "페이지")
  mkdirSync(folder)
  const names = Array.from({ length: 120 }, (_, i) => `페이지/이름-${i}`)
  for (const path of names) writeFileSync(join(cwd, path), "")
  const first = await listFolder(ctx, "페이지")
  expect(first.truncated).toBe(true)
  expect(first.next).toBeDefined()
  await expect(listFolder(ctx, "", first.next)).rejects.toThrow("stale")
  const second = await listFolder(ctx, "페이지", first.next)
  expect(second.truncated).toBe(false)
  expect([...first.items, ...second.items].map(({ path }) => path).sort()).toEqual(names.sort())
  const stale = await listFolder(ctx, "페이지")
  renameSync(folder, join(cwd, "보관"))
  mkdirSync(folder)
  await expect(listFolder(ctx, "페이지", stale.next)).rejects.toThrow("stale")

  rmSync(join(cwd, "보관"), { recursive: true })
  const file = join(folder, "본문")
  writeFileSync(file, "대상\r\n".repeat(115))
  const page = await searchFiles(ctx, "대상")
  expect(page.truncated).toBe(true)
  expect(page.next).toBeDefined()
  await expect(searchFiles(ctx, "다른", undefined, page.next)).rejects.toThrow("stale")
  const last = await searchFiles(ctx, "대상", undefined, page.next)
  expect(last.truncated).toBe(false)
  expect([...page.items, ...last.items].map(({ line }) => line)).toEqual(
    Array.from({ length: 115 }, (_, i) => i + 1),
  )
  const pending = await searchFiles(ctx, "대상")
  writeFileSync(file, "교체")
  await expect(searchFiles(ctx, "대상", undefined, pending.next)).rejects.toThrow("stale")
})

test("R08-AC1 이름만 같은 새 루트와 앱 데이터가 포함된 작업 폴더를 읽지 않는다", async () => {
  const { base, cwd, projects, ctx } = setup()
  const parent = projects.accept(projects.candidate(base).candidateId)
  const overlapping = {
    ...ctx,
    root: inspectRoot(base),
    workspaceId: parent.workspaceId,
    projectId: parent.projectId,
    assertAccess: () => projects.require(parent.projectId),
  }
  await expect(searchFiles(overlapping, "data")).rejects.toThrow("denied")
  await expect(listFolder(overlapping, "")).rejects.toThrow("denied")
  renameSync(cwd, join(base, "원본"))
  mkdirSync(cwd)
  writeFileSync(join(cwd, "대체"), "노출 금지")
  await expect(searchFiles(ctx, "대체")).rejects.toThrow("denied")
  await expect(listFolder(ctx, "")).rejects.toThrow("denied")
})
