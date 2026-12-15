import { randomUUID } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import type { FileTarget } from "../../shared/files"
import { rulesApi } from "../../shared/rules"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import { Objects } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { RulePreview } from "./project-rules"
import { previewProjectTemplates } from "./project-templates"

function setup() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-rules-")))
  const cwd = join(base, "작업")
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
  const objects = new Objects(data, helper)
  const selection = { generation: "first" }
  const target = { projectId, workspaceId }
  function context(w: FileTarget): WorkspaceContext {
    const { revision } = projects.require(w.projectId, w.workspaceId)
    return {
      db,
      root: inspectRoot(cwd),
      objects,
      helper,
      repository: undefined,
      projectId,
      workspaceId,
      sessionId: null,
      generation: selection.generation,
      assertAccess: () => {
        if (projects.require(projectId).revision !== revision) throw new DesktopError("stale")
      },
    }
  }
  const preview = new RulePreview(context)
  return { base, cwd, db, target, selection, preview }
}

test("R12-AC8 신뢰한 작업 위치에서 고정 이름과 상태·경고 여부만 알린다", async () => {
  const { cwd, preview, target } = setup()
  writeFileSync(join(cwd, "AGENTS.md"), "규칙")
  writeFileSync(join(cwd, "worklog.md"), "다른 표기")
  mkdirSync(join(cwd, "DOCUMENTATION.md"))
  mkdirSync(join(cwd, ".omp"))
  const result = await preview.inspect(target)
  expect(result).toEqual({
    reviewId: expect.any(String),
    documents: [
      { name: "AGENTS.md", status: "present" },
      { name: "WORKLOG.md", status: "name" },
      { name: "DOCUMENTATION.md", status: "unreadable" },
      { name: "HANDOFF.md", status: "missing" },
    ],
    warning: true,
  })
  const reply = { requestId: randomUUID(), ok: true, data: result }
  expect(rulesApi.inspect.response.parse(reply)).toEqual(reply)
})

test("R12-AC8 확인된 한 문서만 BOM 없이 원문 그대로 읽는다", async () => {
  const { cwd, preview, target } = setup()
  const text = "안내\r\n<em>서식</em>\n"
  writeFileSync(join(cwd, "AGENTS.md"), `\uFEFF${text}`)
  writeFileSync(join(cwd, "WORKLOG.md"), Buffer.from([0xff]))
  const { reviewId } = await preview.inspect(target)
  const review = { ...target, reviewId }
  await expect(preview.read({ ...review, document: "AGENTS.md" })).resolves.toEqual({ text })
  await expect(preview.read({ ...review, document: "WORKLOG.md" })).rejects.toThrow("unsupported")
  await expect(preview.read({ ...review, document: "HANDOFF.md" })).rejects.toThrow("unsupported")
})

test("R12-AC10 다른 문서의 수정·삭제나 경고 변경 뒤 원래대로 되돌려도 다시 확인한다", async () => {
  const { cwd, preview, target } = setup()
  writeFileSync(join(cwd, "AGENTS.md"), "본문")
  const sibling = join(cwd, "HANDOFF.md")
  writeFileSync(sibling, "기존")
  const { reviewId } = await preview.inspect(target)
  const request = { ...target, reviewId, document: "AGENTS.md" } as const
  writeFileSync(sibling, "수정")
  await expect(preview.read(request)).rejects.toThrow("stale")
  writeFileSync(sibling, "기존")
  await expect(preview.read(request)).rejects.toThrow("stale")
  const next = await preview.inspect(target)
  mkdirSync(join(cwd, ".pi"))
  await expect(preview.read({ ...request, reviewId: next.reviewId })).rejects.toThrow("stale")
  const last = await preview.inspect(target)
  rmSync(sibling)
  await expect(preview.read({ ...request, reviewId: last.reviewId })).rejects.toThrow("stale")
})

test("R12-AC10 같은 대상의 권한 수정과 세대 변경도 기존 원문 읽기를 무효화한다", async () => {
  const { cwd, preview, target, selection, db } = setup()
  writeFileSync(join(cwd, "AGENTS.md"), "규칙")
  const { reviewId } = await preview.inspect(target)
  const request = { ...target, reviewId, document: "AGENTS.md" } as const
  db.exec("UPDATE projects SET revision=revision+1")
  await expect(preview.read(request)).rejects.toThrow("stale")
  const next = await preview.inspect(target)
  const pending = preview.read({ ...request, reviewId: next.reviewId })
  selection.generation = "other"
  await expect(pending).rejects.toThrow("stale")
  selection.generation = "first"
  await expect(preview.read({ ...request, reviewId: next.reviewId })).rejects.toThrow("stale")
})

test("R12-AC10 다른 대상·이전 ID는 거부하고 해당 ID를 닫으면 진행 중인 읽기도 버린다", async () => {
  const { cwd, preview, target } = setup()
  writeFileSync(join(cwd, "AGENTS.md"), "규칙")
  const old = await preview.inspect(target)
  const { reviewId } = await preview.inspect(target)
  const request = { ...target, reviewId, document: "AGENTS.md" } as const
  await expect(preview.read({ ...request, reviewId: old.reviewId })).rejects.toThrow("stale")
  expect(preview.close(old.reviewId)).toBeNull()
  await expect(preview.read(request)).resolves.toEqual({ text: "규칙" })
  await expect(preview.read({ ...request, workspaceId: randomUUID() })).rejects.toThrow("stale")
  const next = await preview.inspect(target)
  const pending = preview.read({ ...request, reviewId: next.reviewId })
  expect(preview.close(next.reviewId)).toBeNull()
  await expect(pending).rejects.toThrow("stale")
  expect(preview.close(next.reviewId)).toBeNull()
})

test("R12-AC9 선택한 문서의 추가분만 순서대로 제시하고 링크 대상은 검토로 남긴다", async () => {
  const { cwd, preview, target } = setup()
  const agents = join(cwd, "AGENTS.md")
  const original = "\uFEFF기존 본문\r\n"
  writeFileSync(agents, original)
  writeFileSync(join(cwd, "WORKLOG.md"), "별도 원문")
  const { reviewId } = await preview.inspect(target)
  const review = { ...target, reviewId }
  const rules = await preview.compare({ ...review, keys: ["sdd", "tdd"] })
  expect(rules.files).toEqual([
    {
      name: "AGENTS.md",
      kind: "append",
      suggestion: expect.stringMatching(/^<!-- omp-desktop:tdd:v1 -->.*명세 우선 개발/s),
    },
  ])
  const result = await preview.compare({ ...review, keys: ["handoff", "docs", "log", "tdd"] })
  expect(result.files).toEqual([
    {
      name: "AGENTS.md",
      kind: "review",
      blocked: ["WORKLOG.md", "DOCUMENTATION.md", "HANDOFF.md"],
      suggestion: expect.stringContaining("테스트 우선 개발"),
    },
    { name: "WORKLOG.md", kind: "append", suggestion: expect.stringContaining("작업 기록") },
    { name: "DOCUMENTATION.md", kind: "create", suggestion: expect.stringContaining("문서 안내") },
    { name: "HANDOFF.md", kind: "create", suggestion: expect.stringContaining("인수인계") },
  ])
  expect(JSON.stringify(result)).not.toMatch(/본문|별도 원문|\]\(/)
  const reply = { requestId: randomUUID(), ok: true, data: result }
  expect(rulesApi.compare.response.parse(reply)).toEqual(reply)
  expect(readFileSync(agents, "utf8")).toBe(original)
  expect(readdirSync(cwd).sort()).toEqual(["AGENTS.md", "WORKLOG.md"])
})

test("R12-AC9 기존 대상 문서가 그대로여도 미리보기에서 연결을 승인하지 않는다", async () => {
  const { cwd, preview, target } = setup()
  const log = previewProjectTemplates("WORKLOG.md", null, ["log"])
  if (log.kind !== "create") throw new Error(log.kind)
  const current = { name: "WORKLOG.md", bytes: log.bytes }
  const agents = previewProjectTemplates("AGENTS.md", null, ["log"], {
    "WORKLOG.md": { status: "unchanged", reviewed: log.bytes, current },
  })
  if (agents.kind !== "create") throw new Error(agents.kind)
  writeFileSync(join(cwd, "WORKLOG.md"), log.bytes)
  writeFileSync(join(cwd, "AGENTS.md"), agents.bytes)
  const { reviewId } = await preview.inspect(target)
  const result = await preview.compare({ ...target, reviewId, keys: ["log"] })
  expect(result.files).toEqual([
    { name: "AGENTS.md", kind: "review", blocked: ["WORKLOG.md"], suggestion: "" },
    { name: "WORKLOG.md", kind: "unchanged" },
  ])
  expect(readFileSync(join(cwd, "AGENTS.md"))).toEqual(agents.bytes)
  expect(readFileSync(join(cwd, "WORKLOG.md"))).toEqual(log.bytes)
})

test("R12-AC9 표기·종류·인코딩·구역 충돌을 생성이나 추가 제안으로 바꾸지 않는다", async () => {
  const { cwd, preview, target } = setup()
  writeFileSync(join(cwd, "agents.md"), "별도 규칙")
  mkdirSync(join(cwd, "WORKLOG.md"))
  writeFileSync(join(cwd, "DOCUMENTATION.md"), Buffer.from([0xff]))
  writeFileSync(join(cwd, "HANDOFF.md"), "~~~")
  const { reviewId } = await preview.inspect(target)
  const review = { ...target, reviewId }
  const result = await preview.compare({ ...review, keys: ["log", "docs", "handoff"] })
  expect(result.files).toEqual([
    { name: "AGENTS.md", kind: "blocked", reason: "name" },
    { name: "WORKLOG.md", kind: "blocked", reason: "unreadable" },
    { name: "DOCUMENTATION.md", kind: "blocked", reason: "encoding" },
    { name: "HANDOFF.md", kind: "blocked", reason: "fence" },
  ])
  await expect(preview.compare({ ...review, keys: ["tdd"] })).resolves.toEqual({
    files: [{ name: "AGENTS.md", kind: "blocked", reason: "name" }],
  })
})

test("R12-AC10 선택하지 않은 문서를 같은 바이트로 바꿔도 비교와 이후 읽기를 거부한다", async () => {
  const { base, cwd, preview, target } = setup()
  const sibling = join(cwd, "WORKLOG.md")
  writeFileSync(sibling, "기존")
  const { reviewId } = await preview.inspect(target)
  const review = { ...target, reviewId }
  renameSync(sibling, join(base, "원본"))
  writeFileSync(sibling, "기존")
  await expect(preview.compare({ ...review, keys: ["tdd"] })).rejects.toThrow("stale")
  rmSync(sibling)
  renameSync(join(base, "원본"), sibling)
  await expect(preview.read({ ...review, document: "WORKLOG.md" })).rejects.toThrow("stale")
})

test("R12-AC10 비교가 진행되는 동안 새 검토를 열면 새 결과만 남긴다", async () => {
  const { preview, target } = setup()
  const { reviewId } = await preview.inspect(target)
  const pending = preview.compare({ ...target, reviewId, keys: ["handoff"] })
  const next = preview.inspect(target)
  const [, current] = await Promise.all([expect(pending).rejects.toThrow("stale"), next])
  await expect(
    preview.compare({ ...target, reviewId: current.reviewId, keys: ["log"] }),
  ).resolves.toEqual({
    files: [
      { name: "AGENTS.md", kind: "review", blocked: ["WORKLOG.md"], suggestion: "" },
      { name: "WORKLOG.md", kind: "create", suggestion: expect.stringContaining("작업 기록") },
    ],
  })
})

test("R12-AC10 먼저 시작한 확인이나 선택 세대가 지난 결과는 확정하지 않는다", async () => {
  const { preview, target, selection } = setup()
  const first = preview.inspect(target)
  const second = preview.inspect(target)
  await Promise.all([
    expect(first).rejects.toThrow("stale"),
    expect(second).resolves.toMatchObject({ warning: false }),
  ])
  const changed = preview.inspect(target)
  selection.generation = "next"
  await expect(changed).rejects.toThrow("stale")
  const cancelled = preview.inspect(target)
  preview.reset()
  await expect(cancelled).rejects.toThrow("stale")
})

test("R12-AC8·9 고정 문서와 중복 없는 선택만 받고 승인·경로·원문은 받지 않는다", () => {
  const requestId = randomUUID()
  const target = { projectId: randomUUID(), workspaceId: randomUUID() }
  const review = { reviewId: randomUUID() }
  const inspected = { ...target, ...review }
  const read = { ...inspected, document: "AGENTS.md" }
  const compare = { ...inspected, keys: ["tdd", "sdd", "log", "docs", "handoff"] }
  for (const [op, input] of [
    [rulesApi.inspect, target],
    [rulesApi.read, read],
    [rulesApi.compare, compare],
    [rulesApi.close, review],
  ] as const) {
    expect(op.request.safeParse({ requestId, input }).success).toBe(true)
    for (const extra of [{ approved: true }, { path: "a" }, { bytes: [] }, { revision: 1 }]) {
      expect(op.request.safeParse({ requestId, input: { ...input, ...extra } }).success).toBe(false)
    }
  }
  for (const input of [
    { ...read, projectId: "bad" },
    { ...read, workspaceId: "bad" },
    { ...read, reviewId: "bad" },
    { ...read, document: "agents.md" },
    { ...read, document: "../AGENTS.md" },
  ]) {
    expect(rulesApi.read.request.safeParse({ requestId, input }).success).toBe(false)
  }
  for (const keys of [[], ["other"], ["log", "log"], [...compare.keys, "tdd"]]) {
    const input = { ...inspected, keys }
    expect(rulesApi.compare.request.safeParse({ requestId, input }).success).toBe(false)
  }
})

test("R12-AC8·9 응답은 네 문서 순서와 해당 정보만 허용한다", () => {
  const reply = { requestId: randomUUID(), ok: true }
  const reviewId = randomUUID()
  const names = ["AGENTS.md", "WORKLOG.md", "DOCUMENTATION.md", "HANDOFF.md"]
  const documents = names.map((name) => ({ name, status: "present" }))
  const inspection = { reviewId, documents, warning: false }
  for (const data of [
    { ...inspection, documents: documents.slice(1) },
    { ...inspection, documents: documents.toReversed() },
    { ...inspection, documents: documents.map(() => documents[0]) },
    { ...inspection, documents: documents.map((d) => ({ ...d, actual: ["other.md"] })) },
    { ...inspection, warning: "주의" },
    { ...inspection, evidence: {} },
  ]) {
    expect(rulesApi.inspect.response.safeParse({ ...reply, data }).success).toBe(false)
  }
  for (const data of [{ text: "", handle: randomUUID() }, { text: "a".repeat(1024 * 1024 + 1) }]) {
    expect(rulesApi.read.response.safeParse({ ...reply, data }).success).toBe(false)
  }
  const file = { name: "AGENTS.md", kind: "append", suggestion: "a" }
  for (const files of [
    [file, file],
    [{ ...file, bytes: [] }],
    [{ ...file, kind: "applied" }],
    [{ ...file, kind: "review", blocked: ["AGENTS.md"] }],
    [{ ...file, kind: "review", blocked: ["WORKLOG.md", "WORKLOG.md"] }],
  ]) {
    expect(rulesApi.compare.response.safeParse({ ...reply, data: { files } }).success).toBe(false)
  }
})
