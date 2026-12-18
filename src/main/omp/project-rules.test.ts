import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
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
import { type RuleDocument, type RuleKey, rulesApi } from "../../shared/rules"
import { openDatabase } from "../database"
import { EditorDrafts } from "../files/drafts"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import { recoveryList } from "../protection/list"
import {
  type Defer,
  objectHelper as helper,
  testMutation,
} from "../protection/object-helper.fixture"
import { Objects } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { RulePreview } from "./project-rules"
import { previewProjectTemplates } from "./project-templates"

function setup(defer: Defer = onTestFinished) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-rules-")))
  const cwd = join(base, "작업")
  const data = join(base, "data")
  mkdirSync(cwd)
  mkdirSync(data)
  const db = openDatabase(data)
  defer(() => {
    db.close()
    rmSync(base, { recursive: true, force: true })
  })
  const projects = new Projects(db)
  const { projectId, workspaceId } = projects.accept(projects.candidate(cwd).candidateId)
  let repository: WorkspaceContext["repository"]
  function git(...args: string[]) {
    repository = inspectRoot(cwd)
    return execFileSync("C:\\Program Files\\Git\\cmd\\git.exe", args, {
      cwd,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
      },
    })
  }
  const objects = new Objects(data, helper)
  const selection: { generation: string; language: "ko" | "en" } = {
    generation: "first",
    language: "ko",
  }
  const target = { projectId, workspaceId }
  function context(w: FileTarget): WorkspaceContext {
    const { revision } = projects.require(w.projectId, w.workspaceId)
    return {
      db,
      root: inspectRoot(cwd),
      objects,
      helper,
      repository,
      projectId,
      workspaceId,
      sessionId: null,
      generation: selection.generation,
      assertAccess: () => {
        if (projects.require(projectId).revision !== revision) throw new DesktopError("stale")
      },
    }
  }
  const preview = new RulePreview(context, () => selection.language)
  async function compare(keys: RuleKey[] = ["tdd"], document: RuleDocument = "AGENTS.md") {
    const { reviewId } = await preview.inspect(target)
    const { planId, files } = await preview.compare({ ...target, reviewId, keys })
    return { request: { ...target, reviewId, planId, document }, files }
  }
  return { base, cwd, db, target, selection, preview, compare, objects, context, git, projects }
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
  expect(result.planId).toBeTypeOf("string")
  expect(result.planId).not.toBe(rules.planId)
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
  const log = previewProjectTemplates("ko", "WORKLOG.md", null, ["log"])
  if (log.kind !== "create") throw new Error(log.kind)
  const current = { name: "WORKLOG.md", bytes: log.bytes }
  const agents = previewProjectTemplates("ko", "AGENTS.md", null, ["log"], {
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
    planId: expect.any(String),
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
    planId: expect.any(String),
    files: [
      { name: "AGENTS.md", kind: "review", blocked: ["WORKLOG.md"], suggestion: "" },
      { name: "WORKLOG.md", kind: "create", suggestion: expect.stringContaining("작업 기록") },
    ],
  })
})

test("R12-AC10 같은 검토의 비교가 겹치면 마지막 선택만 유효하다", async () => {
  const { cwd, preview, target } = setup()
  writeFileSync(join(cwd, "AGENTS.md"), "원본")
  const { reviewId } = await preview.inspect(target)
  const first = preview.compare({ ...target, reviewId, keys: ["tdd"] })
  const last = preview.compare({ ...target, reviewId, keys: ["sdd"] })
  await Promise.all([
    expect(first).rejects.toThrow("stale"),
    expect(last).resolves.toMatchObject({
      planId: expect.any(String),
      files: [{ name: "AGENTS.md", kind: "append", suggestion: expect.stringContaining("명세") }],
    }),
  ])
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

function guard(ctx: WorkspaceContext, name: RuleDocument) {
  const open = ctx.db.prepare("SELECT 1 FROM openEditor WHERE rootIdentity=? AND pathKey=?")
  if (open.get(ctx.root.identity, name.toUpperCase())) throw new DesktopError("conflict")
}

async function unexpectedConsent() {
  expect.fail("동의를 요청할 수 없는 계획")
}

testMutation(
  "R12-AC10 표시 언어가 바뀌면 확인 중이거나 이미 비교한 제안은 게시하지 않는다",
  undefined,
  async (_, defer) => {
    const { cwd, db, preview, compare, selection } = setup(defer)
    const first = await compare()
    selection.language = "en"
    await expect(preview.create(first.request, unexpectedConsent, guard)).rejects.toThrow("stale")
    const next = await compare()
    const confirm = async (_ctx: WorkspaceContext, _document: RuleDocument, text: string) => {
      expect(text).toContain("## Test-driven development")
      expect(text).not.toMatch(/[가-힣]/u)
      selection.language = "ko"
    }
    await expect(preview.create(next.request, confirm, guard)).rejects.toThrow("stale")
    expect(readdirSync(cwd)).toEqual([])
    const path = join(cwd, "AGENTS.md")
    const original = "# Existing instructions\r\n"
    writeFileSync(path, original)
    const append = await compare(["sdd"])
    selection.language = "en"
    await expect(preview.apply(append.request, unexpectedConsent, guard)).rejects.toThrow("stale")
    expect(readFileSync(path, "utf8")).toBe(original)
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  },
)

testMutation(
  "R12-AC9 최초 생성은 승인한 전체 문구만 루트 AGENTS.md에 한 번 게시한다",
  undefined,
  async (_, defer) => {
    const { cwd, db, preview, compare } = setup(defer)
    const { request, files } = await compare(["sdd", "tdd"])
    const file = files[0]
    if (file?.kind !== "create") throw new Error("새 규칙 누락")
    const { suggestion } = file
    expect(suggestion).toMatch(/^<!-- omp-desktop:tdd:v1 -->.*명세 우선 개발/s)
    expect(suggestion).not.toMatch(/\r|\uFEFF|\]\(/)
    file.suggestion = "다른 문구"
    const confirm = async (ctx: WorkspaceContext, document: RuleDocument, text: string) => {
      expect(ctx.root.displayPath).toBe(cwd)
      expect(document).toBe("AGENTS.md")
      expect(text).toBe(suggestion)
      expect(readdirSync(cwd)).toEqual([])
      expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
    }
    await expect(preview.create(request, confirm, guard)).resolves.toEqual({ status: "applied" })
    expect(readdirSync(cwd)).toEqual(["AGENTS.md"])
    expect(readFileSync(join(cwd, "AGENTS.md"))).toEqual(Buffer.from(suggestion))
    expect(
      db.prepare("SELECT sessionId,kind,relativePath,intent,state FROM mutations").all(),
    ).toEqual([
      {
        sessionId: null,
        kind: "editor-save",
        relativePath: "AGENTS.md",
        intent: JSON.stringify({
          kind: "rule-create",
          reviewId: request.reviewId,
          planId: request.planId,
          sha256: hash("sha256", suggestion),
        }),
        state: "completed",
      },
    ])
    await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
  },
)

testMutation(
  "R12-AC10 최초 생성은 기존 적용 경로나 취소한 승인으로 다시 시도할 수 없다",
  undefined,
  async (_, defer) => {
    const { preview, compare, cwd, db, objects } = setup(defer)
    const first = await compare()
    await expect(preview.apply(first.request, unexpectedConsent, guard)).rejects.toThrow(
      "unsupported",
    )
    await expect(preview.create(first.request, unexpectedConsent, guard)).rejects.toThrow("stale")
    const { request } = await compare()
    const cancel = async () => {
      await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
      throw new DesktopError("cancelled")
    }
    await expect(preview.create(request, cancel, guard)).rejects.toThrow("cancelled")
    await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
    expect(readdirSync(cwd)).toEqual([])
    expect(readdirSync(objects.directory)).toEqual([])
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  },
)

testMutation(
  "R12-AC10 최초 생성으로 다른 문서·연결·기존 파일의 추가를 승인하지 않는다",
  undefined,
  async (_, defer) => {
    const { preview, compare, cwd, db } = setup(defer)
    for (const name of ["WORKLOG.md", "DOCUMENTATION.md", "HANDOFF.md", "AGENTS.md"] as const) {
      const { request } = await compare(["tdd", "docs", "handoff", "log"], name)
      await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("unsupported")
    }
    writeFileSync(join(cwd, "AGENTS.md"), "기존")
    const { request } = await compare()
    await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("unsupported")
    expect(readdirSync(cwd)).toEqual(["AGENTS.md"])
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toBe("기존")
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  },
)

testMutation(
  "R12-AC10 최초 생성은 다른 대상·검토·계획이나 승인 중 바뀐 세대를 거부한다",
  undefined,
  async (_, defer) => {
    const { preview, compare, cwd, db, selection } = setup(defer)
    const { request } = await compare()
    for (const key of ["workspaceId", "projectId", "reviewId", "planId"]) {
      const other = { ...request, [key]: randomUUID() }
      await expect(preview.create(other, unexpectedConsent, guard)).rejects.toThrow("stale")
    }
    const change = async () => {
      selection.generation = "next"
    }
    await expect(preview.create(request, change, guard)).rejects.toThrow("stale")
    expect(readdirSync(cwd)).toEqual([])
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  },
)

for (const name of ["AGENTS.md", "agents.md"]) {
  testMutation(
    `R12-AC10 최초 생성 확인 중 생긴 ${name}는 충돌로 보존한다`,
    undefined,
    async (_, defer) => {
      const { cwd, db, compare, preview, objects } = setup(defer)
      const { request } = await compare()
      const path = join(cwd, name)
      await expect(
        preview.create(request, async () => writeFileSync(path, "외부"), guard),
      ).rejects.toThrow("conflict")
      await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
      expect(readdirSync(cwd)).toEqual([name])
      expect(readFileSync(path, "utf8")).toBe("외부")
      expect(readdirSync(objects.directory)).toEqual([])
      expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
    },
  )
}

testMutation(
  "R12-AC10 최초 생성의 승인 뒤 게시가 경합하면 외부 파일을 보존하고 미결로 남긴다",
  undefined,
  async (_, defer) => {
    const { cwd, db, compare, preview } = setup(defer)
    const { request } = await compare()
    const path = join(cwd, "agents.md")
    let raced = false
    const compete = () => {
      if (raced || !db.prepare("SELECT 1 FROM mutations WHERE state='ready'").get()) return
      writeFileSync(path, "외부", { flag: "wx" })
      raced = true
    }
    await expect(preview.create(request, async () => {}, compete)).resolves.toEqual({
      status: "uncertain",
    })
    expect(raced).toBe(true)
    expect(readFileSync(path, "utf8")).toBe("외부")
    expect(db.prepare("SELECT state FROM mutations").all()).toEqual([{ state: "prepared" }])
    await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
  },
)

testMutation(
  "R12-AC10 최초 생성 기록을 시작하지 못했고 파일이 여전히 없으면 미반영이다",
  undefined,
  async (_, defer) => {
    const { cwd, db, compare, preview } = setup(defer)
    const { request } = await compare()
    db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON mutations
    BEGIN SELECT RAISE(ABORT, '저장 불가'); END`)
    await expect(preview.create(request, async () => {}, guard)).resolves.toEqual({
      status: "unchanged",
    })
    expect(readdirSync(cwd)).toEqual([])
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
    await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
  },
)

testMutation(
  "R12-AC10 최초 생성은 열린 편집기와 삭제 뒤 남은 미저장본이 있으면 승인하지 않는다",
  undefined,
  async (_, defer) => {
    const { preview, compare, cwd, db, objects, context, target } = setup(defer)
    const { root, generation } = context(target)
    const first = await compare()
    db.prepare("INSERT INTO openEditor VALUES (?,?)").run(root.identity, "OTHER")
    await expect(preview.create(first.request, unexpectedConsent, guard)).rejects.toThrow(
      "conflict",
    )
    db.exec("DELETE FROM openEditor")
    const drafts = new EditorDrafts(db, {
      isEncryptionAvailable: () => true,
      encryptString: (text) => Buffer.from(text, "utf16le"),
      decryptString: (bytes) => bytes.toString("utf16le"),
    })
    const { request } = await compare()
    const confirm = async () => {
      drafts.save(
        {
          draftId: randomUUID(),
          workspaceId: target.workspaceId,
          rootIdentity: root.identity,
          relativePath: "agents.md",
          version: "원본",
          revision: 0,
        },
        { original: "원본", edited: "편집본", bom: false, generation },
      )
    }
    await expect(preview.create(request, confirm, guard)).rejects.toThrow("conflict")
    expect(drafts.dirty(root.identity, "AGENTS.md")).toBe(true)
    expect(readdirSync(cwd)).toEqual([])
    expect(readdirSync(objects.directory)).toEqual([])
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  },
)

testMutation(
  "R12-AC10 최초 생성은 인덱스 변경과 추적 중인 링크·하위 모듈을 거부한다",
  undefined,
  async (_, defer) => {
    const { preview, compare, cwd, db, git, target, objects } = setup(defer)
    writeFileSync(join(cwd, "other"), "문서")
    git("init", "--quiet")
    const first = await compare()
    const stage = async () => {
      git("add", "other")
    }
    await expect(preview.create(first.request, stage, guard)).rejects.toThrow("conflict")
    const oid = git("hash-object", "other").toString().trim()
    for (const [mode, name] of [
      ["120000", "AGENTS.md"],
      ["160000", "agents.md"],
    ] as const) {
      const ready = await compare()
      const trackLink = async () => {
        git("update-index", "--add", "--cacheinfo", `${mode},${oid},${name}`)
      }
      await expect(preview.create(ready.request, trackLink, guard)).rejects.toThrow("conflict")
      const { reviewId } = await preview.inspect(target)
      const input = { ...target, reviewId, keys: ["tdd" as const] }
      const view = await preview.compare(input)
      expect(view.readOnly).toBe("unsupported")
      expect(view.files).toMatchObject([{ name: "AGENTS.md", kind: "create" }])
      const request = { ...target, reviewId, planId: view.planId, document: "AGENTS.md" as const }
      await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
      git("update-index", "--force-remove", "--", name)
      await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
      expect((await preview.compare(input)).readOnly).toBeUndefined()
    }
    git("update-index", "--add", "--cacheinfo", `120000,${oid},other-link`)
    git("update-index", "--add", "--cacheinfo", `100644,${oid},AGENTS.md`)
    const { reviewId } = await preview.inspect(target)
    const regular = await preview.compare({ ...target, reviewId, keys: ["sdd"] })
    expect(regular.readOnly).toBeUndefined()
    expect(regular.files).toMatchObject([{ name: "AGENTS.md", kind: "create" }])
    expect(readdirSync(objects.directory)).toEqual([])
    expect(readdirSync(cwd).sort()).toEqual([".git", "other"])
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  },
)

test("R12-AC9 동의한 한 문서에만 BOM·CRLF와 마지막 줄을 보존해 추가하고 검토를 닫는다", async () => {
  const { cwd, db, preview, compare, target } = setup()
  const path = join(cwd, "WORKLOG.md")
  const original = "\uFEFF첫 줄\r\n마지막 줄"
  writeFileSync(path, original)
  writeFileSync(join(cwd, "HANDOFF.md"), "다른 문서")
  const { request, files } = await compare(["log", "handoff"], "WORKLOG.md")
  const file = files[1]
  if (file?.kind !== "append") throw new Error("추가분 누락")
  const confirm = async (ctx: WorkspaceContext, document: RuleDocument, suggestion: string) => {
    expect(ctx.root.displayPath).toBe(cwd)
    expect(document).toBe("WORKLOG.md")
    expect(suggestion).toBe(file.suggestion)
    expect(readFileSync(path, "utf8")).toBe(original)
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  }
  await expect(preview.apply(request, confirm, guard)).resolves.toEqual({ status: "applied" })
  expect(readFileSync(path, "utf8")).toBe(
    `${original}\r\n\r\n${file.suggestion.replaceAll("\n", "\r\n")}`,
  )
  expect(readFileSync(join(cwd, "HANDOFF.md"), "utf8")).toBe("다른 문서")
  expect(db.prepare("SELECT sessionId,relativePath,state FROM mutations").all()).toEqual([
    { sessionId: null, relativePath: "WORKLOG.md", state: "completed" },
  ])
  await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
  await expect(
    preview.compare({ ...target, reviewId: request.reviewId, keys: ["handoff"] }),
  ).rejects.toThrow("stale")
})

test("R12-AC10 확인을 취소하면 기록·사본이 없고 동의 대기 중에도 계획을 재사용할 수 없다", async () => {
  const { cwd, db, preview, compare, objects } = setup()
  const path = join(cwd, "AGENTS.md")
  writeFileSync(path, "원본")
  const { request } = await compare()
  const cancel = async () => {
    await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
    throw new DesktopError("cancelled")
  }
  await expect(preview.apply(request, cancel, guard)).rejects.toThrow("cancelled")
  await expect(preview.apply(request, cancel, guard)).rejects.toThrow("stale")
  expect(readFileSync(path, "utf8")).toBe("원본")
  expect(readdirSync(cwd)).toEqual(["AGENTS.md"])
  expect(readdirSync(objects.directory)).toEqual([])
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})

testMutation(
  "R12-AC10 작업 기록 추가를 취소하면 규칙과 연결 문서를 보존하고 다른 문서에도 같은 비교를 쓰지 못한다",
  undefined,
  async (_, defer) => {
    const { cwd, db, preview, compare, objects } = setup(defer)
    const originals = {
      "AGENTS.md": Buffer.from("\uFEFF기존 규칙\r\n"),
      "WORKLOG.md": Buffer.from("\uFEFF첫 기록\r\n마지막 기록"),
      "HANDOFF.md": Buffer.from("다음 작업\n"),
    }
    for (const [name, bytes] of Object.entries(originals)) writeFileSync(join(cwd, name), bytes)
    const { request, files } = await compare(["log", "docs", "handoff"], "WORKLOG.md")
    expect(files).toMatchObject([
      { name: "AGENTS.md", kind: "review" },
      { name: "WORKLOG.md", kind: "append" },
      { name: "DOCUMENTATION.md", kind: "create" },
      { name: "HANDOFF.md", kind: "append" },
    ])
    const cancel = async (_ctx: WorkspaceContext, document: RuleDocument) => {
      expect(document).toBe("WORKLOG.md")
      throw new DesktopError("cancelled")
    }
    await expect(preview.apply(request, cancel, guard)).rejects.toThrow("cancelled")
    await expect(
      preview.apply({ ...request, document: "HANDOFF.md" }, unexpectedConsent, guard),
    ).rejects.toThrow("stale")
    expect(readdirSync(cwd).sort()).toEqual(Object.keys(originals).sort())
    for (const [name, bytes] of Object.entries(originals)) {
      expect(readFileSync(join(cwd, name))).toEqual(bytes)
    }
    expect(readdirSync(objects.directory)).toEqual([])
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  },
)

test("R12-AC10 선택 변경은 표시한 계획만 닫고 늦은 취소는 새 비교를 지우지 않는다", async () => {
  const { cwd, db, preview, compare, target } = setup()
  writeFileSync(join(cwd, "AGENTS.md"), "원본")
  const { request } = await compare()
  const { reviewId, planId } = request
  preview.close(reviewId, planId)
  await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
  const next = await preview.compare({ ...target, reviewId, keys: ["sdd"] })
  preview.close(reviewId, planId)
  const current = { ...request, planId: next.planId }
  const cancel = async () => {
    throw new DesktopError("cancelled")
  }
  await expect(preview.apply(current, cancel, guard)).rejects.toThrow("cancelled")
  const second = await compare()
  await preview.read(second.request)
  await expect(preview.apply(second.request, unexpectedConsent, guard)).rejects.toThrow("stale")
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})
test("R12-AC10 새 비교는 이전 계획만 무효화하고 승인에 쓸 문구는 요청·응답과 분리한다", async () => {
  const { cwd, db, preview, compare, target } = setup()
  writeFileSync(join(cwd, "AGENTS.md"), "원본")
  const { request } = await compare()
  const keys: RuleKey[] = ["sdd"]
  const pending = preview.compare({ ...target, reviewId: request.reviewId, keys })
  keys[0] = "tdd"
  await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
  const { planId, files } = await pending
  const file = files[0]
  if (file?.kind !== "append") throw new Error("추가분 누락")
  expect(file.suggestion).toContain("명세 우선 개발")
  file.suggestion = "다른 내용"
  const cancel = async (_ctx: WorkspaceContext, _name: RuleDocument, suggestion: string) => {
    expect(suggestion).toContain("명세 우선 개발")
    throw new DesktopError("cancelled")
  }
  await expect(preview.apply({ ...request, planId }, cancel, guard)).rejects.toThrow("cancelled")
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})

test("R12-AC10 생성·검토·비교 불가·변경 없음은 동의를 요청하거나 게시하지 않는다", async () => {
  const { cwd, preview, compare, db } = setup()
  const log = previewProjectTemplates("ko", "WORKLOG.md", null, ["log"])
  if (log.kind !== "create") throw new Error(log.kind)
  writeFileSync(join(cwd, "AGENTS.md"), "원본")
  writeFileSync(join(cwd, "WORKLOG.md"), log.bytes)
  writeFileSync(join(cwd, "HANDOFF.md"), "~~~")
  for (const [document, kind] of [
    ["AGENTS.md", "review"],
    ["WORKLOG.md", "unchanged"],
    ["DOCUMENTATION.md", "create"],
    ["HANDOFF.md", "blocked"],
  ] as const) {
    const { request, files } = await compare(["tdd", "log", "docs", "handoff"], document)
    expect(files).toContainEqual(expect.objectContaining({ name: document, kind }))
    await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("unsupported")
    await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
  }
  expect(readdirSync(cwd).sort()).toEqual(["AGENTS.md", "HANDOFF.md", "WORKLOG.md"])
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})

test("R12-AC10 비교 직후 같은 바이트인 다른 파일로 교체해도 확인창을 열지 않는다", async () => {
  const { cwd, base, db, preview, compare } = setup()
  const path = join(cwd, "AGENTS.md")
  writeFileSync(path, "원본")
  const { request } = await compare()
  renameSync(path, join(base, "원본"))
  writeFileSync(path, "원본")
  await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
  expect(readFileSync(path, "utf8")).toBe("원본")
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})

test("R12-AC10 동의 중 신뢰를 철회하면 게시하지 않는다", async () => {
  const { cwd, db, preview, compare, projects, target, objects } = setup()
  const path = join(cwd, "AGENTS.md")
  writeFileSync(path, "원본")
  const { request } = await compare()
  const revoke = async () => {
    projects.revoke(target.projectId, projects.require(target.projectId).revision)
  }
  await expect(preview.apply(request, revoke, guard)).rejects.toThrow("denied")
  expect(readFileSync(path, "utf8")).toBe("원본")
  expect(readdirSync(objects.directory)).toEqual([])
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})

test.each(["선택 해제", "권한 변경", "세대 변경", "원문 편집", "다른 문서", "경고"])(
  "R12-AC10 동의 중 %s 뒤에는 쓰지 않는다",
  async (change) => {
    const { cwd, db, preview, compare, selection, objects } = setup()
    const path = join(cwd, "AGENTS.md")
    writeFileSync(path, "원본")
    const { request } = await compare()
    const confirm = async () => {
      if (change === "선택 해제") preview.reset()
      if (change === "권한 변경") db.exec("UPDATE projects SET revision=revision+1")
      if (change === "세대 변경") selection.generation = "other"
      if (change === "원문 편집") writeFileSync(path, "외부 편집")
      if (change === "다른 문서") writeFileSync(join(cwd, "WORKLOG.md"), "새 문서")
      if (change === "경고") mkdirSync(join(cwd, ".pi"))
    }
    await expect(preview.apply(request, confirm, guard)).rejects.toThrow("stale")
    expect(readFileSync(path, "utf8")).toBe(change === "원문 편집" ? "외부 편집" : "원본")
    expect(readdirSync(objects.directory)).toEqual([])
    expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  },
)

test.each(["검토", "비교"])("R12-AC10 동의 중 새 %s만 남긴다", async (change) => {
  const { cwd, db, preview, compare, target } = setup()
  const path = join(cwd, "AGENTS.md")
  writeFileSync(path, "원본")
  const { request } = await compare()
  let reviewId = request.reviewId
  const confirm = async () => {
    if (change === "검토") reviewId = (await preview.inspect(target)).reviewId
    else await preview.compare({ ...target, reviewId, keys: ["sdd"] })
  }
  await expect(preview.apply(request, confirm, guard)).rejects.toThrow("stale")
  await expect(preview.read({ ...target, reviewId, document: "AGENTS.md" })).resolves.toEqual({
    text: "원본",
  })
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})

test("R12-AC10 열린 편집기와 확인 중 생긴 해당 문서의 미저장본을 보호한다", async () => {
  const { cwd, db, preview, compare, target, context, objects } = setup()
  const relativePath = "AGENTS.md"
  const path = join(cwd, relativePath)
  writeFileSync(path, "원본")
  const { root, generation } = context(target)
  const first = await compare()
  db.prepare("INSERT INTO openEditor VALUES (?,?)").run(root.identity, relativePath.toUpperCase())
  await expect(preview.apply(first.request, unexpectedConsent, guard)).rejects.toThrow("conflict")
  db.exec("DELETE FROM openEditor")
  const { request } = await compare()
  const drafts = new EditorDrafts(db, {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text, "utf16le"),
    decryptString: (bytes) => bytes.toString("utf16le"),
  })
  const confirm = async () => {
    drafts.save(
      {
        draftId: randomUUID(),
        workspaceId: target.workspaceId,
        rootIdentity: root.identity,
        relativePath,
        version: "원본",
        revision: 0,
      },
      { original: "원본", edited: "편집본", bom: false, generation },
    )
  }
  const checkDraft = (ctx: WorkspaceContext, name: RuleDocument) => {
    if (drafts.dirty(ctx.root.identity, name)) throw new DesktopError("conflict")
  }
  await expect(preview.apply(request, confirm, checkDraft)).rejects.toThrow("conflict")
  expect(drafts.dirty(root.identity, relativePath)).toBe(true)
  expect(readFileSync(path, "utf8")).toBe("원본")
  expect(readdirSync(objects.directory)).toEqual([])
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})

for (const reason of ["잠금", "분리 색인"]) {
  testMutation(
    `R12-AC9 Git ${reason}일 때 최초 생성은 다시 비교해야만 승인할 수 있다`,
    undefined,
    async (_, defer) => {
      const { cwd, target, db, preview, git } = setup(defer)
      const path = join(cwd, "AGENTS.md")
      git("init", "--quiet")
      const lock = join(cwd, ".git", "index.lock")
      if (reason === "잠금") writeFileSync(lock, "")
      else git("config", "core.splitIndex", "true")
      const { reviewId } = await preview.inspect(target)
      const input = { ...target, reviewId, keys: ["tdd" as const] }
      const missing = await preview.compare(input)
      const file = missing.files[0]
      if (file?.kind !== "create") throw new Error("새 규칙 누락")
      expect(missing.readOnly).toBe(reason === "잠금" ? "conflict" : "unsupported")
      const request = {
        ...target,
        reviewId,
        planId: missing.planId,
        document: "AGENTS.md" as const,
      }
      await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
      if (reason === "잠금") rmSync(lock)
      else git("config", "--unset", "core.splitIndex")
      await expect(preview.create(request, unexpectedConsent, guard)).rejects.toThrow("stale")
      expect(readdirSync(cwd)).not.toContain("AGENTS.md")
      expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
      const fresh = await preview.compare(input)
      expect(fresh.readOnly).toBeUndefined()
      await expect(
        preview.create({ ...request, planId: fresh.planId }, async () => {}, guard),
      ).resolves.toEqual({ status: "applied" })
      expect(readFileSync(path, "utf8")).toBe(file.suggestion)
    },
  )
}

for (const reason of ["잠금", "분리 색인"]) {
  testMutation(
    `R12-AC9 Git ${reason}에서도 내용을 비교하되 해당 계획으로 쓰지 않는다`,
    undefined,
    async (_, defer) => {
      const { cwd, target, db, preview, git } = setup(defer)
      const path = join(cwd, "AGENTS.md")
      git("init", "--quiet")
      const lock = join(cwd, ".git", "index.lock")
      if (reason === "잠금") writeFileSync(lock, "")
      else git("config", "core.splitIndex", "true")
      const { reviewId } = await preview.inspect(target)
      const input = { ...target, reviewId, keys: ["tdd" as const] }
      const missing = await preview.compare({ ...input, keys: ["tdd", "log"] })
      expect(missing.files).toMatchObject([
        { name: "AGENTS.md", kind: "review" },
        { name: "WORKLOG.md", kind: "create" },
      ])
      expect(missing.readOnly).toBeUndefined()
      const refused = {
        ...target,
        reviewId,
        planId: missing.planId,
        document: "AGENTS.md" as const,
      }
      await expect(preview.create(refused, unexpectedConsent, guard)).rejects.toThrow("unsupported")
      await expect(preview.create(refused, unexpectedConsent, guard)).rejects.toThrow("stale")
      expect(readdirSync(cwd)).not.toContain("AGENTS.md")
      writeFileSync(path, "원본")
      const review = await preview.inspect(target)
      const current = { ...input, reviewId: review.reviewId }
      const view = await preview.compare(current)
      expect(view.readOnly).toBe(reason === "잠금" ? "conflict" : "unsupported")
      expect(view.files).toEqual([
        {
          name: "AGENTS.md",
          kind: "append",
          suggestion: expect.stringContaining("테스트 우선 개발"),
        },
      ])
      const reply = { requestId: randomUUID(), ok: true, data: view }
      expect(rulesApi.compare.response.parse(reply)).toEqual(reply)
      if (reason === "잠금") rmSync(lock)
      else git("config", "--unset", "core.splitIndex")
      const request = {
        ...target,
        reviewId: review.reviewId,
        planId: view.planId,
        document: "AGENTS.md" as const,
      }
      await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
      expect(readFileSync(path, "utf8")).toBe("원본")
      expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
      const fresh = await preview.compare(current)
      expect(fresh.readOnly).toBeUndefined()
      await expect(
        preview.apply({ ...request, planId: fresh.planId }, async () => {}, guard),
      ).resolves.toEqual({ status: "applied" })
      expect(readFileSync(path, "utf8")).toContain("테스트 우선 개발")
    },
  )
}

test.each(["전", "중"])("R12-AC10 확인 %s 인덱스만 바뀌어도 충돌이다", async (when) => {
  const { cwd, db, preview, compare, git, objects } = setup()
  const path = join(cwd, "AGENTS.md")
  writeFileSync(path, "원본")
  writeFileSync(join(cwd, "other"), "다른 파일")
  git("init", "--quiet")
  git("add", "AGENTS.md")
  const { request } = await compare()
  if (when === "전") git("add", "other")
  const confirm = async () => {
    if (when === "전") expect.fail("이전 인덱스 기준으로 동의 요청")
    git("add", "other")
  }
  await expect(preview.apply(request, confirm, guard)).rejects.toThrow("conflict")
  expect(readFileSync(path, "utf8")).toBe("원본")
  expect(readdirSync(objects.directory)).toEqual([])
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
})

test("R12-AC10 게시 기록을 시작하지 못하고 원본이 확인되면 미반영이다", async () => {
  const { cwd, db, preview, compare } = setup()
  const path = join(cwd, "AGENTS.md")
  writeFileSync(path, "원본")
  const { request } = await compare()
  db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON mutations
    BEGIN SELECT RAISE(ABORT, '저장 불가'); END`)
  const result = await preview.apply(request, async () => {}, guard)
  expect(result).toEqual({ status: "unchanged" })
  expect(readFileSync(path, "utf8")).toBe("원본")
  expect(db.prepare("SELECT * FROM mutations").all()).toEqual([])
  await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
})

test("R12-AC10 게시 중 편집 충돌이면 원본이 남아도 확인 필요이며 작업 위치에 미결로 보인다", async () => {
  const { cwd, db, preview, compare, context, target } = setup()
  const path = join(cwd, "AGENTS.md")
  writeFileSync(path, "원본")
  const { request } = await compare()
  let interrupted = false
  const interrupt = () => {
    if (!interrupted && db.prepare("SELECT 1 FROM mutations WHERE state='ready'").get()) {
      interrupted = true
      throw new DesktopError("conflict")
    }
  }
  await expect(preview.apply(request, async () => {}, interrupt)).resolves.toEqual({
    status: "uncertain",
  })
  expect(readFileSync(path, "utf8")).toBe("원본")
  expect(interrupted).toBe(true)
  const { view } = await recoveryList(context(target))
  expect(view.items).toEqual([])
  expect(view.interruptions).toMatchObject([{ path: "AGENTS.md" }])
  await expect(preview.apply(request, unexpectedConsent, guard)).rejects.toThrow("stale")
})

test.each(["권한 변경", "같은 바이트로 교체"])(
  "R12-AC10 게시 완료 후 재확인 중 %s이면 확인 필요다",
  async (change) => {
    const { base, cwd, db, preview, compare } = setup()
    const path = join(cwd, "AGENTS.md")
    writeFileSync(path, "원본")
    const { request } = await compare()
    let changed = false
    const disturb = () => {
      if (changed || !db.prepare("SELECT 1 FROM mutations WHERE state='completed'").get()) return
      changed = true
      if (change === "권한 변경") throw new DesktopError("stale")
      const published = join(base, "게시본")
      renameSync(path, published)
      writeFileSync(path, readFileSync(published))
    }
    await expect(preview.apply(request, async () => {}, disturb)).resolves.toEqual({
      status: "uncertain",
    })
    expect(changed).toBe(true)
    expect(readFileSync(path, "utf8")).toContain("테스트 우선 개발")
    expect(db.prepare("SELECT state FROM mutations").all()).toEqual([{ state: "completed" }])
  },
)

test("R12-AC8·9 고정 문서와 중복 없는 선택만 받고 승인·경로·원문은 받지 않는다", () => {
  const requestId = randomUUID()
  const target = { projectId: randomUUID(), workspaceId: randomUUID() }
  const review = { reviewId: randomUUID() }
  const inspected = { ...target, ...review }
  const read = { ...inspected, document: "AGENTS.md" }
  const compare = { ...inspected, keys: ["tdd", "sdd", "log", "docs", "handoff"] }
  const apply = { ...read, planId: randomUUID() }
  for (const document of ["WORKLOG.md", "DOCUMENTATION.md", "HANDOFF.md"])
    expect(
      rulesApi.create.request.safeParse({ requestId, input: { ...apply, document } }).success,
    ).toBe(false)
  for (const [op, input] of [
    [rulesApi.inspect, target],
    [rulesApi.read, read],
    [rulesApi.compare, compare],
    [rulesApi.apply, apply],
    [rulesApi.create, apply],
    [rulesApi.close, review],
    [rulesApi.close, { ...review, planId: apply.planId }],
  ] as const) {
    expect(op.request.safeParse({ requestId, input }).success).toBe(true)
    for (const extra of [{ approved: true }, { path: "a" }, { bytes: [] }, { revision: 1 }]) {
      expect(op.request.safeParse({ requestId, input: { ...input, ...extra } }).success).toBe(false)
    }
  }
  for (const input of [
    read,
    { ...apply, planId: "bad" },
    { ...apply, document: "other" },
    { ...apply, keys: ["tdd"] },
    { ...apply, text: "임의의 추가분" },
    { ...apply, suggestion: "임의의 추가분" },
  ]) {
    expect(rulesApi.apply.request.safeParse({ requestId, input }).success).toBe(false)
    expect(rulesApi.create.request.safeParse({ requestId, input }).success).toBe(false)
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
  const planId = randomUUID()
  for (const data of [
    { files: [file] },
    { files: [file], planId: "invalid" },
    { files: [file], planId, readOnly: "forged" },
  ]) {
    expect(rulesApi.compare.response.safeParse({ ...reply, data }).success).toBe(false)
  }
  for (const files of [
    [file, file],
    [{ ...file, bytes: [] }],
    [{ ...file, kind: "applied" }],
    [{ ...file, kind: "review", blocked: ["AGENTS.md"] }],
    [{ ...file, kind: "review", blocked: ["WORKLOG.md", "WORKLOG.md"] }],
  ]) {
    const data = { planId, files }
    expect(rulesApi.compare.response.safeParse({ ...reply, data }).success).toBe(false)
  }
})
