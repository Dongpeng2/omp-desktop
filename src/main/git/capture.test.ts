import { execFileSync } from "node:child_process"
import { createHash, hash, randomUUID } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { deflateSync } from "node:zlib"
import { expect, onTestFinished, test } from "vitest"
import type { GitSide } from "../../shared/changes"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { capture } from "./capture"
import { gitCommand } from "./command"
import { decodeRawIndex } from "./flags"
import { planIndex } from "./plan"
import { Review } from "./review"

function setup(format = "sha1") {
  const base = realpathSync.native(mkdtempSync(join(process.cwd(), ".capture-")))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, "본체")
  const home = join(base, "home")
  const folder = join(base, "private")
  const userData = join(base, "userData")
  for (const path of [cwd, home, folder, userData]) mkdirSync(path)
  writeFileSync(join(userData, "existing"), "keep")
  function git(at: string, ...command: string[]) {
    const { executable, args, options } = gitCommand(at)
    return execFileSync(
      executable,
      [...args, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...command],
      {
        ...options,
        env: {
          ...options.env,
          GIT_ALLOW_PROTOCOL: command[0] === "clone" ? "file" : "",
          HOME: home,
          XDG_CONFIG_HOME: home,
          USERPROFILE: home,
          GIT_ATTR_NOSYSTEM: "1",
        },
      },
    )
      .toString()
      .trimEnd()
  }
  git(cwd, "init", "-q", "--template=", "-b", "main", `--object-format=${format}`)
  const repository = inspectRoot(cwd)
  const options = {
    repository,
    workspace: repository,
    folder,
    check: () => expect(inspectRoot(cwd)).toEqual(repository),
  }
  return { cwd, base, git, options }
}

function reviewCase(format = "sha1") {
  const { cwd, base, git, options } = setup(format)
  const file = join(cwd, "한글.txt")
  writeFileSync(file, "첫째\n마지막\n")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "original")
  writeFileSync(file, "첫째\n스테이지\n")
  git(cwd, "add", ".")
  writeFileSync(file, "디스크\n스테이지")
  writeFileSync(join(cwd, "새 파일"), "")
  writeFileSync(join(cwd, "바이너리"), Buffer.from([0]))
  const before = hashes(base)
  const changes = new Review()
  const link = {
    projectId: randomUUID(),
    workspaceId: randomUUID(),
    sessionId: randomUUID(),
    generation: randomUUID(),
  }
  return { file, base, before, changes, link, options: { ...options, revision: 1 } }
}

async function listed(format = "sha1") {
  const { file, base, before, changes, link, options } = reviewCase(format)
  const { files, branch, revision } = await changes.list(options, link)
  expect(branch).toBe("main")
  function find(path: string) {
    const entry = files.find((item) => item.path === path)
    if (!entry) throw new Error(`Missing selection: ${path}`)
    return entry.id
  }
  const id = find("한글.txt")
  expect(files).toContainEqual({ path: "한글.txt", id, staged: "modified", unstaged: "modified" })
  const selected = { link, revision, id, side: "staged" as const }
  return { file, base, before, changes, link, options, selected, find }
}

test("R09-AC3 스테이징 검토는 온전한 로컬 작성자와 인덱스 변경만 확인한다", async () => {
  const { cwd, base, git, options } = setup()
  const source = { ...options, revision: 1 }
  const link = { projectId: randomUUID(), workspaceId: randomUUID() }
  const review = new Review()
  git(cwd, "config", "--local", "user.email", "fixture@example.invalid")
  const empty = await review.list(source, link)
  await expect(review.staged(source, { link, revision: empty.revision })).resolves.toEqual({
    branch: "main",
    files: [],
    author: null,
  })
  git(cwd, "config", "--local", "user.name", "작성자")
  writeFileSync(join(cwd, "notes"), "staged")
  git(cwd, "add", "notes")
  writeFileSync(join(cwd, "notes"), "unstaged")
  writeFileSync(join(cwd, "other"), "untracked")
  const before = hashes(base)
  const listing = await review.list(source, link)
  expect(JSON.stringify(listing)).not.toContain("fixture@example.invalid")
  const request = { link, revision: listing.revision }
  await expect(review.staged(source, request)).resolves.toEqual({
    branch: "main",
    files: [{ path: "notes", staged: "added" }],
    author: { name: "작성자", email: "fixture@example.invalid" },
  })
  expect(hashes(base)).toEqual(before)
  await expect(review.staged({ ...source, revision: 2 }, request)).rejects.toThrow("stale")
  git(cwd, "config", "--local", "user.name", "name\u202ereversed")
  await expect(review.staged(source, request)).rejects.toThrow("stale")
  const unsafe = await review.list(source, link)
  await expect(review.staged(source, { link, revision: unsafe.revision })).resolves.toMatchObject({
    author: null,
  })
  writeFileSync(join(cwd, "binary"), Buffer.from([0]))
  git(cwd, "add", "binary")
  const blocked = await review.list(source, link)
  await expect(review.staged(source, { link, revision: blocked.revision })).rejects.toThrow(
    "unsupported",
  )
})

test("R09-AC4 로컬 브랜치는 압축 참조·일반 참조와 등록된 모든 위치의 커밋 전 이름을 구분한다", async () => {
  const { cwd, git, base, options } = setup()
  git(cwd, "commit", "--allow-empty", "-qm", "initial")
  git(cwd, "branch", "topic/검토")
  git(cwd, "tag", "topic/검토")
  git(cwd, "pack-refs", "--all")
  const other = join(base, "linked")
  git(cwd, "worktree", "add", "-q", "-b", "side", other)
  const unborn = join(base, "unborn")
  git(cwd, "worktree", "add", "-q", "--detach", unborn)
  git(unborn, "symbolic-ref", "HEAD", "refs/heads/future")
  const before = hashes(base)
  const review = new Review()
  for (const at of [cwd, other]) {
    const source = { ...options, workspace: inspectRoot(at), revision: 1 }
    const link = { projectId: randomUUID(), workspaceId: randomUUID() }
    const { revision } = await review.list(source, link)
    await expect(review.branches(source, { link, revision })).resolves.toEqual({
      detached: false,
      items: [
        { name: at === cwd ? "main" : "side", position: "current", unborn: false },
        { name: "future", position: "other", unborn: true },
        { name: at === cwd ? "side" : "main", position: "other", unborn: false },
        { name: "topic/검토", position: "none", unborn: false },
      ],
    })
    expect(hashes(base)).toEqual(before)
  }
})

test("R09-AC4 분리 HEAD와 이름 없는 목록은 잠김·모호한 이름·만료와 다르다", async () => {
  const { cwd, git, options, base } = setup("sha256")
  git(cwd, "commit", "--allow-empty", "-qm", "base")
  git(cwd, "checkout", "--detach", "-q")
  git(cwd, "branch", "-D", "main")
  const review = new Review()
  const link = { projectId: randomUUID(), workspaceId: randomUUID() }
  const source = { ...options, revision: 1 }
  const { revision } = await review.list(source, link)
  await expect(review.branches(source, { link, revision })).resolves.toEqual({
    detached: true,
    items: [],
  })
  await expect(
    review.branches(source, { link: { ...link, projectId: randomUUID() }, revision }),
  ).rejects.toThrow("stale")
  await expect(review.branches(source, { link, revision: randomUUID() })).rejects.toThrow("stale")
  const lock = join(cwd, ".git", "HEAD.lock")
  writeFileSync(lock, "owner")
  const before = hashes(base)
  await expect(review.branches(source, { link, revision })).rejects.toThrow("conflict")
  expect(hashes(base)).toEqual(before)
})

test.each(["locked", "bisect", "alias", "unreadable", "ambiguous"])(
  "R09-AC4 다른 위치 또는 이름을 확인하지 못하면 일부 목록을 주지 않는다 · %s",
  async (reason) => {
    const { cwd, git, options, base } = setup()
    git(cwd, "commit", "--allow-empty", "-qm", "base")
    git(cwd, "worktree", "add", "-q", "-b", "topic", join(base, "linked"))
    const admin = join(cwd, ".git", "worktrees", "linked")
    const review = new Review()
    const link = { projectId: randomUUID(), workspaceId: randomUUID() }
    const source = { ...options, revision: 1 }
    const { revision } = await review.list(source, link)
    if (reason === "locked") writeFileSync(join(admin, "locked"), "hold")
    if (reason === "bisect") writeFileSync(join(admin, "BISECT_START"), "topic\n")
    if (reason === "alias") git(cwd, "symbolic-ref", "refs/heads/alias", "refs/heads/main")
    if (reason === "unreadable") writeFileSync(join(admin, "HEAD"), "bad\n")
    if (reason === "ambiguous") writeFileSync(join(admin, "HEAD"), "ref: refs/heads/TOPIC\n")
    const before = hashes(base)
    await expect(review.branches(source, { link, revision })).rejects.toBeInstanceOf(DesktopError)
    expect(hashes(base)).toEqual(before)
  },
)

test("R09-AC1 같은 파일의 두 비교에서 스테이징과 디스크를 구별하고 원본을 보존한다", async () => {
  const { changes, options, selected, base, before } = await listed()
  const staged = await changes.diff(options, selected)
  expect(staged).toMatchObject({
    before: { text: "첫째\n마지막\n" },
    after: { text: "첫째\n스테이지\n" },
    blocks: [{ before: { at: 1, count: 1 }, after: { at: 1, count: 1 } }],
  })
  expect(await changes.diff(options, { ...selected, side: "unstaged" })).toMatchObject({
    before: { text: "첫째\n스테이지\n" },
    after: { text: "디스크\n스테이지" },
  })
  expect(hashes(base)).toEqual(before)
  expect(readdirSync(options.folder)).toEqual([])
})

test("R09-AC1 빈 파일은 없는 파일과 다르고 선택·연결·신뢰가 바뀐 요청은 거부한다", async () => {
  const { changes, options, selected, base, before, link, find } = await listed()
  expect(
    await changes.diff(options, { ...selected, id: find("새 파일"), side: "untracked" }),
  ).toEqual({
    comparisonId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    before: null,
    after: { text: "", mode: "100644" },
    blocks: [],
  })
  await expect(changes.diff(options, { ...selected, side: "untracked" })).rejects.toThrow("stale")
  await expect(
    changes.diff(options, { ...selected, id: find("바이너리"), side: "untracked" }),
  ).rejects.toThrow("stale")
  await expect(
    changes.diff(options, { ...selected, link: { ...link, generation: randomUUID() } }),
  ).rejects.toThrow("stale")
  await expect(changes.diff({ ...options, revision: 2 }, selected)).rejects.toThrow("stale")
  expect(hashes(base)).toEqual(before)
  expect(readdirSync(options.folder)).toEqual([])
})

test("R09-AC1 같은 선택을 다시 열면 이전 비교와 뒤늦게 끝난 요청은 사용할 수 없다", async () => {
  const { changes, options, selected, base, before } = await listed()
  const first = await changes.diff(options, selected)
  const [, next] = await Promise.all([
    expect(changes.diff(options, selected)).rejects.toThrow("stale"),
    changes.diff(options, selected),
  ])
  expect(next.comparisonId).not.toBe(first.comparisonId)
  expect(hashes(base)).toEqual(before)
})

test("R08-AC2 Git 비교 인용은 Unstage를 소비하지 않는다", { timeout: 10_000 }, async () => {
  const { changes, options, selected, base, before } = await listed()
  const { comparisonId, blocks } = await changes.diff(options, selected)
  const blockId = blocks[0]?.id
  if (!blockId) throw new Error("변경 묶음 없음")
  const request = {
    ...selected,
    comparisonId,
    blockId,
    version: "after" as const,
    page: 0,
    range: { start: 3, end: 7, expected: "스테이지" },
  }
  await expect(changes.selection(options, request)).resolves.toEqual({
    path: "한글.txt",
    text: "스테이지",
    startLine: 2,
    startColumn: 1,
    endLine: 2,
    endColumn: 5,
  })
  const preview = { ...selected, comparisonId, action: "unstage" as const, selection: [blockId] }
  const pending = changes.preview(options, preview)
  await expect(changes.selection(options, request)).rejects.toThrow("stale")
  await expect(pending).resolves.toMatchObject({ result: { text: "첫째\n마지막\n" } })
  await expect(changes.preview(options, preview)).rejects.toThrow("stale")
  expect(hashes(base)).toEqual(before)
})

test("R08-AC2 Git 이전 쪽도 경로·세대·양쪽 원문을 확인한다", { timeout: 10_000 }, async () => {
  const { changes, options, selected, link, find, file } = await listed()
  const target = { ...selected, side: "unstaged" as const }
  const { comparisonId, blocks } = await changes.diff(options, target)
  const blockId = blocks[0]?.id
  if (!blockId) throw new Error("변경 묶음 없음")
  const request = {
    ...target,
    comparisonId,
    blockId,
    version: "before" as const,
    page: 0,
    range: { start: 0, end: 2, expected: "첫째" },
  }
  for (const changed of [
    { link: { ...link, generation: randomUUID() }, page: 1 },
    { id: find("새 파일") },
    { side: "staged" as const },
    { version: "after" as const },
    { revision: randomUUID() },
    { comparisonId: randomUUID() },
  ]) {
    await expect(changes.selection(options, { ...request, ...changed })).rejects.toThrow("stale")
  }
  await expect(changes.selection(options, { ...request, blockId: randomUUID() })).rejects.toThrow(
    "invalid",
  )
  await expect(changes.selection(options, request)).resolves.toMatchObject({ text: "첫째" })
  renameSync(file, `${file}.moved`)
  await expect(changes.selection(options, request)).rejects.toThrow("stale")
  renameSync(`${file}.moved`, file)
  writeFileSync(file, "다른 디스크\n스테이지")
  await expect(changes.selection(options, request)).rejects.toThrow("stale")
})

const formats = ["sha1", "sha256"] as const

function inventory(base: string) {
  const files = hashes(base)
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    const stat = lstatSync(path, { bigint: true })
    files.set(
      path,
      `${stat.dev}:${stat.ino}:${stat.mode}:${entry.isFile() ? stat.mtimeNs : ""}:${files.get(path) ?? ""}`,
    )
  }
  return files
}

async function listing(options: Parameters<typeof capture>[0]) {
  const changes = new Review()
  const source = { ...options, revision: 1 }
  const link = { projectId: randomUUID(), workspaceId: randomUUID() }
  const { files, revision } = await changes.list(source, link)
  function select(path: string, side: GitSide) {
    const file = files.find((item) => item.path === path)
    if (!file) throw new Error(`비교 대상 없음: ${path}`)
    return { id: file.id, side, link, revision }
  }
  async function open(path: string, side: GitSide) {
    const selected = select(path, side)
    const { comparisonId, blocks } = await changes.diff(source, selected)
    const action = side === "staged" ? ("unstage" as const) : ("stage" as const)
    const request = { ...selected, action, comparisonId, selection: "all" as const }
    return { request, ids: blocks.map(({ id }) => id) }
  }
  return { changes, source, select, open }
}

test("R08-AC2 Git 변경 묶음 양쪽만 100행씩 나눈다", { timeout: 10_000 }, async () => {
  const { cwd, git, options } = setup()
  const file = join(cwd, "a.txt")
  writeFileSync(file, `x\n=\n${"h\n".repeat(97)}`)
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "original")
  writeFileSync(file, "y\n=\na\r\nb\r\nc\r\n")
  git(cwd, "add", ".")
  const { changes, source, open } = await listing(options)
  const { request, ids } = await open("a.txt", "staged")
  const [first, second] = ids
  if (!first || !second) throw new Error("두 변경 묶음 필요")
  // 앞 묶음 2행과 뒤 묶음 이전 원문 97행 다음에 a(100), b(101), c(102)가 보인다.
  const selection = { ...request, version: "after" as const, blockId: second, page: 0 }
  for (const item of [
    { range: { start: 2, end: 3, expected: "=" } },
    { blockId: first, range: { start: 4, end: 5, expected: "a" } },
    { range: { start: 4, end: 7, expected: "a\nb" } },
    { range: { start: 4, end: 6, expected: "a\n" } },
    { range: { start: 6, end: 7, expected: "b" } },
    { page: 1, range: { start: 8, end: 10, expected: "c\n" } },
  ]) {
    await expect(changes.selection(source, { ...selection, ...item })).rejects.toThrow("invalid")
  }
  await expect(
    changes.selection(source, { ...selection, range: { start: 4, end: 5, expected: "a" } }),
  ).resolves.toMatchObject({ text: "a", startLine: 3 })
  await expect(
    changes.selection(source, {
      ...selection,
      page: 1,
      range: { start: 6, end: 9, expected: "b\nc" },
    }),
  ).resolves.toMatchObject({ text: "b\r\nc", startLine: 4, endLine: 5, endColumn: 2 })
})

test("R08-AC2 Git 인용 중 재비교·Stage·목록 갱신은 인용을 막는다", {
  timeout: 15_000,
}, async () => {
  const { cwd, options, base } = setup()
  writeFileSync(join(cwd, "f"), "new")
  const before = inventory(base)
  const { changes, source, open } = await listing(options)
  async function compare() {
    const { request, ids } = await open("f", "untracked")
    const blockId = ids[0]
    if (!blockId) throw new Error("변경 묶음 없음")
    return {
      ...request,
      version: "after" as const,
      blockId,
      page: 0,
      range: { start: 0, end: 3, expected: "new" },
    }
  }
  const first = await compare()
  const [, next] = await Promise.all([
    expect(changes.selection(source, first)).rejects.toThrow("stale"),
    compare(),
  ])
  await expect(changes.selection(source, first)).rejects.toThrow("stale")
  await Promise.all([
    expect(changes.selection(source, next)).rejects.toThrow("stale"),
    expect(changes.preview(source, next)).resolves.toMatchObject({ result: { text: "new" } }),
  ])
  const last = await compare()
  await Promise.all([
    expect(changes.selection(source, last)).rejects.toThrow("stale"),
    changes.list(source, last.link),
  ])
  expect(inventory(base)).toEqual(before)
})

test("R08-AC2 Git 인용은 실제 경로와 선택 밖 원문도 보호한다", { timeout: 10_000 }, async () => {
  const { cwd, options } = setup()
  writeFileSync(join(cwd, "secrets.txt"), "safe")
  writeFileSync(join(cwd, "f"), "safe\npassword=synthetic")
  const { changes, source, open } = await listing(options)
  for (const path of ["secrets.txt", "f"]) {
    const { request, ids } = await open(path, "untracked")
    const blockId = ids[0]
    if (!blockId) throw new Error("변경 묶음 없음")
    const quote = {
      ...request,
      version: "after" as const,
      blockId,
      page: 0,
      range: { start: 0, end: 4, expected: "safe" },
    }
    await expect(changes.selection(source, quote)).rejects.toThrow("denied")
  }
})

for (const format of formats) {
  test.each(["unstaged", "staged"] as const)(
    `R09-AC1 ${format} %s 두 블록의 모든 조합과 마지막 개행을 표시한 방향으로만 적용한다`,
    { timeout: 30_000 },
    async (side) => {
      const { cwd, base, git, options } = setup(format)
      const file = join(cwd, "f")
      writeFileSync(file, "H1\r\n중간\nH2\n")
      writeFileSync(join(cwd, "keep"), "keep")
      git(cwd, "add", ".")
      git(cwd, "commit", "-qm", "first")
      writeFileSync(file, "I1\r\n중간\nI2")
      git(cwd, "add", "f")
      writeFileSync(file, "W1\n중간\nW2\n")
      const keep = git(cwd, "rev-parse", ":keep")
      const before = inventory(base)
      const { changes, source, open } = await listing(options)
      const expected =
        side === "staged"
          ? ["H1\r\n중간\nI2", "I1\r\n중간\nH2\n", "H1\r\n중간\nH2\n"]
          : ["W1\n중간\nI2", "I1\r\n중간\nW2\n", "W1\n중간\nW2\n"]
      for (const mask of [0, 1, 2, 3]) {
        const { request, ids } = await open("f", side)
        expect(ids).toHaveLength(2)
        const selection = ids.filter((_, i) => mask & (1 << i))
        const pending = changes.plan(source, { ...request, selection })
        if (!mask) {
          await expect(pending).rejects.toThrow("invalid")
          continue
        }
        const plan = await pending
        const text = expected[mask - 1] as string
        expect(plan.desired?.bytes.toString()).toBe(text)
        const oid = hash(format, `blob ${Buffer.byteLength(text)}\0${text}`)
        expect(decodeRawIndex(plan.candidate, format).entries).toMatchObject([
          { relativePath: "f", oid },
          { relativePath: "keep", oid: keep },
        ])
      }
      expect(inventory(base)).toEqual(before)
    },
  )
}

test.each(formats)(
  "R09-AC1 %s 생성·삭제·모드 전환은 명시적 전체로만 계획하고 빈 ITA도 일반 항목으로 바꾼다",
  { timeout: 45_000 },
  async (format) => {
    const { cwd, base, git, options } = setup(format)
    for (const name of ["gone", "removed", "mode", "executable"])
      writeFileSync(join(cwd, name), "original")
    git(cwd, "add", ".")
    git(cwd, "commit", "-qm", "original")
    git(cwd, "rm", "-q", "removed")
    rmSync(join(cwd, "gone"))
    writeFileSync(join(cwd, "mode"), "changed")
    writeFileSync(join(cwd, "added"), "added")
    git(cwd, "add", "mode", "added")
    git(cwd, "update-index", "--chmod=+x", "mode", "executable")
    writeFileSync(join(cwd, "new"), "new")
    writeFileSync(join(cwd, "empty"), "")
    writeFileSync(join(cwd, "intent"), "")
    git(cwd, "add", "-N", "intent")
    const before = inventory(base)
    const { changes, source, open } = await listing(options)
    for (const [path, side, text] of [
      ["added", "staged", null],
      ["gone", "unstaged", null],
      ["removed", "staged", "original"],
      ["new", "untracked", "new"],
      ["mode", "staged", "original"],
      ["executable", "staged", "original"],
      ["empty", "untracked", ""],
      ["intent", "unstaged", ""],
    ] as const) {
      const { request, ids } = await open(path, side)
      if (ids.length) {
        await expect(changes.plan(source, { ...request, selection: ids })).rejects.toThrow(
          "unsupported",
        )
        await expect(changes.plan(source, request)).rejects.toThrow("stale")
      }
      const plan = await changes.plan(
        source,
        ids.length ? (await open(path, side)).request : request,
      )
      const entry = decodeRawIndex(plan.candidate, format).entries.find(
        (e) => e.relativePath === path,
      )
      if (text === null) {
        expect(entry).toBeUndefined()
        expect(plan.desired).toBeNull()
        expect(plan.object).toBeNull()
      } else {
        expect(entry).toMatchObject({
          mode: "100644",
          intent: false,
          oid: hash(format, `blob ${text.length}\0${text}`),
        })
        expect(plan.desired?.bytes.toString()).toBe(text)
        if (path === "new") expect(plan.object?.kind).toBe("new")
      }
    }
    expect(inventory(base)).toEqual(before)
  },
)

test.each(formats)(
  "R09-AC1 %s 새 비교·방향·원래 목록과 출처·블록 식별자가 일치해야 한다",
  { timeout: 25_000 },
  async (format) => {
    const { cwd, base, git, options } = setup(format)
    writeFileSync(join(cwd, "f"), "old\nsame\nold")
    git(cwd, "add", ".")
    git(cwd, "commit", "-qm", "first")
    writeFileSync(join(cwd, "f"), "index\nsame\nindex")
    git(cwd, "add", ".")
    writeFileSync(join(cwd, "f"), "work\nsame\nwork")
    writeFileSync(join(cwd, "other"), "new")
    const before = inventory(base)
    const { changes, source, open } = await listing(options)
    const previous = await open("f", "staged")
    const current = await open("f", "staged")
    await expect(changes.plan(source, previous.request)).rejects.toThrow("stale")
    await expect(
      changes.plan(source, { ...current.request, selection: previous.ids }),
    ).rejects.toThrow("invalid")
    for (const side of ["staged", "unstaged", "untracked"] as const) {
      const { request } = await open(side === "untracked" ? "other" : "f", side)
      const action = side === "staged" ? "stage" : "unstage"
      await expect(changes.plan(source, { ...request, action })).rejects.toThrow("invalid")
    }
    const duplicate = await open("f", "unstaged")
    const [first] = duplicate.ids
    if (!first) throw new Error("첫 블록 없음")
    await expect(
      changes.plan(source, { ...duplicate.request, selection: [first, first] }),
    ).rejects.toThrow("invalid")
    for (const changed of [
      { id: randomUUID() },
      { side: "unstaged" as const },
      { revision: randomUUID() },
      { link: { projectId: randomUUID(), workspaceId: randomUUID() } },
    ]) {
      const { request } = await open("f", "staged")
      await expect(changes.plan(source, { ...request, ...changed })).rejects.toThrow("stale")
    }
    const { request } = await open("f", "staged")
    await expect(changes.plan({ ...source, revision: 2 }, request)).rejects.toThrow("stale")
    const latest = await open("f", "staged")
    await Promise.all([
      expect(changes.plan(source, latest.request)).rejects.toThrow("stale"),
      changes.list(source, request.link),
    ])
    await expect(changes.plan(source, latest.request)).rejects.toThrow("stale")
    expect(inventory(base)).toEqual(before)
  },
)

for (const format of formats) {
  test.each(["HEAD", "index", "file", "worktree", "lock"] as const)(
    `R09-AC1 ${format} %s 교체 후 이전 목록과 비교를 모두 거절한다`,
    { timeout: 15_000 },
    async (change) => {
      const { cwd, base, git, options } = setup(format)
      writeFileSync(join(cwd, "f"), "old")
      git(cwd, "add", ".")
      git(cwd, "commit", "-qm", "first")
      const linked = join(base, "linked")
      git(cwd, "worktree", "add", "-qb", "topic", linked)
      writeFileSync(join(linked, "f"), "new")
      const { source, changes, open } = await listing({
        ...options,
        workspace: inspectRoot(linked),
      })
      const { request } = await open("f", "unstaged")
      const admin = join(cwd, ".git", "worktrees", "linked")
      if (change === "lock") writeFileSync(join(admin, "index.lock"), "owner")
      else if (change === "worktree") {
        renameSync(linked, join(base, "previous"))
        mkdirSync(linked)
        for (const name of [".git", "f"])
          copyFileSync(join(base, "previous", name), join(linked, name))
        source.workspace = inspectRoot(linked)
      } else {
        const path = change === "file" ? join(linked, "f") : join(admin, change)
        renameSync(path, join(base, "previous"))
        copyFileSync(join(base, "previous"), path)
      }
      const before = inventory(base)
      const reason = change === "lock" ? "conflict" : "stale"
      await expect(changes.plan(source, request)).rejects.toThrow(reason)
      await expect(changes.diff(source, request)).rejects.toThrow(reason)
      expect(inventory(base)).toEqual(before)
    },
  )
}

test.each(formats)(
  "R09-AC1 %s 연결 Worktree에서만 후보를 만들고 같아 보이는 본체로 바꾸지 않는다",
  { timeout: 15_000 },
  async (format) => {
    const { cwd, base, git, options } = setup(format)
    writeFileSync(join(cwd, "f"), "old")
    git(cwd, "add", ".")
    git(cwd, "commit", "-qm", "first")
    const linked = join(base, "linked")
    git(cwd, "worktree", "add", "-qb", "topic", linked)
    writeFileSync(join(linked, "f"), "linked")
    git(linked, "add", ".")
    writeFileSync(join(linked, "f"), "work")
    writeFileSync(join(cwd, "f"), "work")
    const before = inventory(base)
    const { changes, source, open } = await listing({ ...options, workspace: inspectRoot(linked) })
    const { request } = await open("f", "unstaged")
    const plan = await changes.plan(source, request)
    const admin = join(cwd, ".git", "worktrees", "linked")
    expect(plan.adminIdentity).toBe(inspectRoot(admin).identity)
    expect(plan.originalSha256).toBe(hash("sha256", readFileSync(join(admin, "index"))))
    expect(plan.desired?.bytes.toString()).toBe("work")
    const next = await open("f", "unstaged")
    await expect(
      changes.plan({ ...source, workspace: options.workspace }, next.request),
    ).rejects.toThrow("stale")
    expect(inventory(base)).toEqual(before)
  },
)

test.each(formats)(
  "R09-AC1 %s 묶음으로만 남은 원문과 잘못된 느슨한 사본을 새 객체로 오인하지 않는다",
  { timeout: 30_000 },
  async (format) => {
    const { cwd, base, git, options } = setup(format)
    const path = join(cwd, "f")
    writeFileSync(path, "old")
    git(cwd, "add", ".")
    git(cwd, "commit", "-qm", "first")
    const old = git(cwd, "rev-parse", ":f")
    writeFileSync(path, "head")
    git(cwd, "commit", "-qam", "second")
    git(cwd, "repack", "-adq")
    expect(existsSync(join(cwd, ".git", "objects", old.slice(0, 2), old.slice(2)))).toBe(false)
    writeFileSync(path, "staged")
    git(cwd, "add", ".")
    writeFileSync(path, "work")
    const wanted = git(cwd, "hash-object", "--no-filters", "f")
    const fan = join(cwd, ".git", "objects", wanted.slice(0, 2))
    mkdirSync(fan, { recursive: true })
    writeFileSync(join(fan, wanted.slice(2)), deflateSync("blob 4\0fake"))
    const before = inventory(base)
    const { changes, source, open } = await listing(options)
    const peek = await open("f", "staged")
    await expect(changes.preview(source, peek.request)).resolves.toMatchObject({
      result: { text: "head" },
    })
    expect(inventory(base)).toEqual(before)
    const packed = await open("f", "staged")
    await expect(changes.plan(source, packed.request)).rejects.toThrow("unsupported")
    const wrong = await open("f", "unstaged")
    await expect(changes.plan(source, wrong.request)).rejects.toThrow("conflict")
    expect(inventory(base)).toEqual(before)
    writeFileSync(path, "old")
    const previousStores = inventory(base)
    const historical = await listing(options)
    const previous = await historical.open("f", "unstaged")
    await expect(historical.changes.plan(historical.source, previous.request)).rejects.toThrow(
      "unsupported",
    )
    expect(inventory(base)).toEqual(previousStores)
    writeFileSync(path, "first\nstaged\nlast")
    const untouched = inventory(base)
    const fresh = await listing(options)
    const { request } = await fresh.open("f", "unstaged")
    const plan = await fresh.changes.plan(fresh.source, request)
    expect(plan.object?.kind).toBe("new")
    expect(plan.oid).toBe(git(cwd, "hash-object", "--no-filters", "f"))
    expect(inventory(base)).toEqual(untouched)
  },
)

test.each(formats)(
  "R09-AC1 %s 인덱스가 없거나 지원하지 않는 항목이 섞이면 일반 파일도 계획하지 않는다",
  { timeout: 15_000 },
  async (format) => {
    const { base, git, cwd, options } = setup(format)
    writeFileSync(join(cwd, "new"), "ordinary")
    writeFileSync(join(cwd, "converted"), "work\r\n")
    writeFileSync(join(cwd, "control"), "a\u202eb")
    const oid = git(cwd, "hash-object", "-w", "--no-filters", "new")
    for (const kind of ["absent", "empty", "symlink"]) {
      if (kind === "empty") {
        git(cwd, "read-tree", "--empty")
        writeFileSync(join(cwd, "new"), "not in the object store")
      }
      if (kind === "symlink") {
        writeFileSync(join(cwd, "new"), "ordinary")
        git(cwd, "update-index", "--add", "--cacheinfo", `120000,${oid},link`)
      }
      const before = inventory(base)
      const { changes, source, open } = await listing(options)
      await expect(open("converted", "untracked")).rejects.toThrow("stale")
      await expect(open("control", "untracked")).rejects.toThrow("stale")
      const { request } = await open("new", "untracked")
      await expect(changes.plan(source, request)).rejects.toThrow("unsupported")
      expect(inventory(base)).toEqual(before)
    }
  },
)

test.each(formats)(
  "R09-AC1 %s 계획 수집 도중 작업 파일이 달라지면 선택을 폐기한다",
  { timeout: 10_000 },
  async (format) => {
    const { file, base, changes, options, selected } = await listed(format)
    const { comparisonId } = await changes.diff(options, selected)
    const request = { ...selected, comparisonId, action: "unstage", selection: "all" } as const
    const before = inventory(base)
    const pending = changes.plan(options, request)
    writeFileSync(file, "새 내용")
    await expect(pending).rejects.toThrow("conflict")
    await expect(changes.plan(options, request)).rejects.toThrow("stale")
    expect(readFileSync(file, "utf8")).toBe("새 내용")
    const after = inventory(base)
    before.delete(file)
    after.delete(file)
    expect(after).toEqual(before)
  },
)

test.each(formats)(
  "R09-AC1 %s 열린 비교 한 번만 원래 인덱스에서 Unstage를 계획한다",
  async (format) => {
    const { changes, options, selected, base, before } = await listed(format)
    const admin = join(options.workspace.displayPath, ".git")
    const index = join(admin, "index")
    const stat = lstatSync(index, { bigint: true })
    const { comparisonId } = await changes.diff(options, selected)
    const request = { ...selected, comparisonId, action: "unstage", selection: "all" } as const
    await expect(changes.plan(options, { ...request, comparisonId: randomUUID() })).rejects.toThrow(
      "stale",
    )
    const preparing = changes.plan(options, request)
    await expect(changes.plan(options, request)).rejects.toThrow("stale")
    const plan = await preparing
    const bytes = Buffer.from("첫째\n마지막\n")
    const oid = createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
    expect(plan).toMatchObject({
      path: "한글.txt",
      action: "unstage",
      format,
      rootIdentity: options.workspace.identity,
      adminIdentity: inspectRoot(admin).identity,
      originalIdentity: `${stat.dev}:${stat.ino}`,
      originalSha256: before.get(index),
      mtime: String(stat.mtimeNs / 100n + 116444736000000000n),
      scopeSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      candidateSha256: hash("sha256", plan.candidate),
      desired: { mode: "100644", bytes },
      oid,
      object: { kind: "loose" },
    })
    expect(decodeRawIndex(plan.candidate, format).entries).toMatchObject([
      { relativePath: "한글.txt", oid, mode: "100644" },
    ])
    await expect(changes.plan(options, request)).rejects.toThrow("stale")
    expect(hashes(base)).toEqual(before)
    expect(readdirSync(options.folder)).toEqual([])
  },
)

test.each(formats)(
  "R09-AC1 %s 같은 항목과 다른 볼륨의 연결 인덱스는 준비하지 않는다",
  async (format) => {
    const { cwd, base, git, options } = setup(format)
    writeFileSync(join(cwd, "f"), "old\n")
    git(cwd, "add", ".")
    git(cwd, "commit", "-qm", "first")
    const linked = join(base, "linked")
    git(cwd, "worktree", "add", "-qb", "topic", linked)
    writeFileSync(join(linked, "f"), "new\n")
    const before = hashes(base)
    const workspace = inspectRoot(linked)
    const snapshot = await capture({ ...options, workspace })
    const entry = snapshot.entries.get("f")
    if (!entry?.index || !entry.work) throw new Error("비교 원문 없음")
    expect(() => planIndex(snapshot, "f", entry.index)).toThrow("invalid")
    const other = workspace.identity.startsWith("0:") ? "1:2" : "0:2"
    expect(() => planIndex({ ...snapshot, rootIdentity: other }, "f", entry.work)).toThrow(
      "unsupported",
    )
    expect(hashes(base)).toEqual(before)
  },
)

test("R09-AC1 비교 후 시각을 되돌린 수정과 재조회 전의 선택을 거부한다", async () => {
  const { file, changes, options, selected, link } = await listed()
  const old = statSync(file)
  writeFileSync(file, "편집본\n스테이지")
  utimesSync(file, old.atime, old.mtime)
  await expect(changes.diff(options, { ...selected, side: "unstaged" })).rejects.toThrow("stale")
  await changes.list(options, link)
  await expect(changes.diff(options, selected)).rejects.toThrow("stale")
})
function hashes(dir: string) {
  const result = new Map<string, string>()
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    if (entry.isFile())
      result.set(path, createHash("sha256").update(readFileSync(path)).digest("hex"))
  }
  return result
}

test("R09-AC1 연결 Worktree의 HEAD·복사 인덱스·디스크 원문을 구분하고 양쪽 저장소를 보존한다", async () => {
  const { cwd, base, git, options } = setup()
  const name = "-한글 [a].doc"
  writeFileSync(join(cwd, name), "head\r\n")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  const linked = join(base, "다른 작업")
  git(cwd, "worktree", "add", "-qb", "topic", linked)
  writeFileSync(join(linked, name), "index\r\n")
  git(linked, "add", ".")
  writeFileSync(join(linked, name), "work")
  writeFileSync(join(linked, ".gitignore"), "ignored\n")
  writeFileSync(join(linked, "ignored"), "excluded")
  writeFileSync(join(linked, "new"), "")
  const before = hashes(base)
  const result = await capture({ ...options, workspace: inspectRoot(linked) })
  expect(result.ref).toBe("refs/heads/topic")
  expect(result.entries.get(name)).toMatchObject({
    head: { bytes: Buffer.from("head\r\n") },
    index: { bytes: Buffer.from("index\r\n") },
    work: { bytes: Buffer.from("work") },
    changes: { staged: "modified", unstaged: "modified" },
  })
  expect(result.entries.get("new")).toMatchObject({
    head: null,
    index: null,
    work: { bytes: Buffer.alloc(0) },
    changes: { untracked: true },
  })
  expect(result.entries.has("ignored")).toBe(false)
  expect(hashes(base)).toEqual(before)
  expect(readdirSync(options.folder)).toEqual([])
})

test("R09-AC1 로컬 복제본의 원격·브랜치·작성자 정보는 실행하지 않고 비교한다", async () => {
  const { base, cwd, git, options } = setup()
  writeFileSync(join(cwd, "f"), "old")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  const clone = join(base, "복제본")
  git(base, "clone", "-q", "--template=", "--no-hardlinks", cwd, clone)
  git(clone, "config", "user.name", "Fixture")
  git(clone, "config", "user.email", "test@example.invalid")
  writeFileSync(join(clone, "f"), "new")
  const repository = inspectRoot(clone)
  const source = { ...options, workspace: repository, repository }
  const before = hashes(base)
  expect((await capture(source)).entries.get("f")?.changes).toEqual({ unstaged: "modified" })
  expect(hashes(base)).toEqual(before)
  git(clone, "config", "remote.origin.promisor", "true")
  await expect(capture(source)).rejects.toThrow("unsupported")
  git(clone, "config", "--unset", "remote.origin.promisor")
  git(clone, "config", "include.path", "other")
  await expect(capture(source)).rejects.toThrow("unsupported")
})

const blocked = { head: null, index: null, work: null, changes: { blocked: "unsupported" } }

test("R09-AC1 LF 인덱스와 CRLF 디스크의 차이는 수정으로 단정하지 않는다", async () => {
  const { cwd, git, options } = setup()
  writeFileSync(join(cwd, "converted"), "a\n")
  writeFileSync(join(cwd, "same"), "b\r\n")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  writeFileSync(join(cwd, "converted"), "a\r\n")
  writeFileSync(join(cwd, "new"), "new\r\n")
  expect(git(cwd, "-c", "core.autocrlf=true", "hash-object", "--path=converted", "converted")).toBe(
    git(cwd, "rev-parse", ":converted"),
  )
  const before = hashes(cwd)
  const { entries } = await capture(options)
  expect(entries.get("converted")).toMatchObject(blocked)
  expect(entries.get("new")).toMatchObject(blocked)
  expect(entries.get("same")?.changes).toEqual({})
  expect(entries.get("same")?.work?.bytes).toEqual(Buffer.from("b\r\n"))
  expect(hashes(cwd)).toEqual(before)
})

test("R09-AC1 혼합 자료에서 대형·이진·LFS·특수 모드는 개별 차단하고 변경 원문을 보존한다", async () => {
  const { cwd, git, options } = setup()
  writeFileSync(join(cwd, "good"), "head\n")
  writeFileSync(join(cwd, "binary"), Buffer.from([0, 1]))
  writeFileSync(join(cwd, "large"), Buffer.alloc(1024 * 1024 + 1, 65))
  writeFileSync(join(cwd, "asset"), "pointer")
  writeFileSync(join(cwd, ".gitattributes"), "asset filter=lfs diff=lfs\n")
  git(cwd, "add", ".")
  const target = git(cwd, "rev-parse", ":asset")
  git(cwd, "update-index", "--add", "--cacheinfo", `120000,${target},link`)
  git(cwd, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},module`)
  git(cwd, "commit", "-qm", "initial")
  writeFileSync(join(cwd, "good"), "index\n")
  writeFileSync(join(cwd, "binary"), "now text")
  writeFileSync(join(cwd, "large"), "small")
  writeFileSync(join(cwd, "invalid"), Buffer.from([255]))
  git(cwd, "add", "good", "binary", "large", "invalid")
  writeFileSync(join(cwd, "good"), "work")
  writeFileSync(join(cwd, "asset"), "work")
  writeFileSync(join(cwd, "invalid"), "work")
  writeFileSync(join(cwd, "new"), Buffer.from([0]))
  mkdirSync(join(cwd, "module"))
  const before = hashes(cwd)
  const { entries } = await capture(options)
  for (const path of ["binary", "large", "asset", "link", "module", "invalid", "new"])
    expect(entries.get(path)).toMatchObject(blocked)
  expect(entries.get("good")).toMatchObject({
    head: { bytes: Buffer.from("head\n") },
    index: { bytes: Buffer.from("index\n") },
    work: { bytes: Buffer.from("work") },
    changes: { staged: "modified", unstaged: "modified" },
  })
  expect(hashes(cwd)).toEqual(before)
  expect(readdirSync(options.folder)).toEqual([])
})

test("R09-AC1 같은 원문도 인덱스·디스크 변환 지시가 있으면 clean으로 오인하지 않는다", async () => {
  const { cwd, git, options } = setup()
  writeFileSync(join(cwd, "f"), "a\n")
  writeFileSync(join(cwd, ".gitattributes"), "f filter=probe\n")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  writeFileSync(join(cwd, ".gitattributes"), "")
  const staged = hashes(cwd)
  expect((await capture(options)).entries.get("f")).toMatchObject(blocked)
  expect(hashes(cwd)).toEqual(staged)
  git(cwd, "add", ".")
  writeFileSync(join(cwd, ".gitattributes"), "f text eol=crlf\n")
  const disk = hashes(cwd)
  expect((await capture(options)).entries.get("f")).toMatchObject(blocked)
  expect(hashes(cwd)).toEqual(disk)
  git(cwd, "config", "filter.probe.clean", "echo bad > ran")
  git(cwd, "config", "diff.probe.textconv", "echo bad > ran")
  git(cwd, "config", "diff.external", "echo bad > ran")
  writeFileSync(join(cwd, ".gitattributes"), "f filter=probe diff=probe\n")
  const before = hashes(cwd)
  await expect(capture(options)).rejects.toThrow("unsupported")
  expect(existsSync(join(cwd, "ran"))).toBe(false)
  expect(hashes(cwd)).toEqual(before)
})

test.each(["ref", "packed-refs", "index", "attributes", "ignore", "work", "config"])(
  "R09-AC1 수집 중 %s 변경 시 비교를 폐기한다",
  async (target) => {
    const { cwd, git, options } = setup()
    const work = join(cwd, "f")
    writeFileSync(work, "abc")
    git(cwd, "add", ".")
    git(cwd, "commit", "-qm", "initial")
    const pending = capture(options)
    const admin = join(cwd, ".git")
    switch (target) {
      case "ref":
        writeFileSync(join(admin, "refs", "heads", "main"), `${"1".repeat(40)}\n`)
        break
      case "packed-refs":
        writeFileSync(join(admin, "packed-refs"), `${"1".repeat(40)} refs/heads/main\n`)
        break
      case "index":
        writeFileSync(join(admin, "index"), "changed")
        break
      case "attributes":
        writeFileSync(join(cwd, ".gitattributes"), "f text\n")
        break
      case "ignore":
        writeFileSync(join(cwd, ".gitignore"), "ignored\n")
        break
      case "work": {
        const { atime, mtime } = statSync(work)
        writeFileSync(work, "xyz")
        utimesSync(work, atime, mtime)
        break
      }
      case "config":
        writeFileSync(join(admin, "config"), "[core]\n\tbare = true\n")
    }
    await expect(pending).rejects.toThrow("conflict")
    expect(readdirSync(options.folder)).toEqual([])
  },
)

test("R09-AC1 SHA-256 packed HEAD와 원본 blob을 사용하며 replace ref를 무시한다", async () => {
  const { cwd, git, options } = setup("sha256")
  mkdirSync(join(cwd, "dir"))
  const path = "dir/nested"
  writeFileSync(join(cwd, path), "old")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  const old = git(cwd, "rev-parse", "HEAD")
  const oldBlob = git(cwd, "rev-parse", `HEAD:${path}`)
  writeFileSync(join(cwd, path), "new")
  git(cwd, "commit", "-qam", "next")
  const current = git(cwd, "rev-parse", "HEAD")
  git(cwd, "update-ref", `refs/replace/${current}`, old)
  git(cwd, "update-ref", `refs/replace/${git(cwd, "rev-parse", `:${path}`)}`, oldBlob)
  git(cwd, "pack-refs", "--all")
  const before = hashes(cwd)
  const result = await capture(options)
  expect(result.oid).toBe(current)
  const entry = result.entries.get(path)
  expect(entry?.changes).toEqual({})
  for (const bytes of [entry?.head?.bytes, entry?.index?.bytes, entry?.work?.bytes])
    expect(bytes?.toString()).toBe("new")
  expect(hashes(cwd)).toEqual(before)
})

test("R09-AC1 ITA와 빈 파일을 구분하고 skip·assume은 clean이나 삭제로 간주하지 않는다", async () => {
  const { cwd, git, options } = setup()
  for (const name of ["skip", "assume", "intent", "empty"]) writeFileSync(join(cwd, name), "")
  git(cwd, "add", "skip", "assume", "empty")
  git(cwd, "add", "-N", "intent")
  git(cwd, "update-index", "--skip-worktree", "skip")
  git(cwd, "update-index", "--assume-unchanged", "assume")
  rmSync(join(cwd, "skip"))
  writeFileSync(join(cwd, "assume"), "modified")
  const { entries } = await capture(options)
  expect(entries.get("intent")).toMatchObject({
    index: null,
    flags: { intent: true },
    changes: { unstaged: "added" },
  })
  expect(entries.get("empty")).toMatchObject({
    index: { bytes: Buffer.alloc(0) },
    changes: { staged: "added" },
  })
  expect(entries.get("skip")?.changes).toEqual({ blocked: "unsupported" })
  expect(entries.get("assume")?.changes).toEqual({ blocked: "unsupported" })
})

test("R09-AC1 커밋 전 빈 인덱스 부재를 확인하며 신뢰가 바뀌면 결과를 폐기한다", async () => {
  const { cwd, options } = setup()
  writeFileSync(join(cwd, "f"), "untracked")
  const { entries } = await capture(options)
  expect(entries.get("f")?.changes).toEqual({ untracked: true })
  const { changes, source, open } = await listing(options)
  const { request } = await open("f", "untracked")
  await expect(changes.preview(source, request)).resolves.toMatchObject({
    result: { text: "untracked" },
  })
  await expect(changes.preview(source, request)).rejects.toThrow("stale")
  expect(existsSync(join(cwd, ".git", "index"))).toBe(false)
  let trusted = true
  const pending = capture({
    ...options,
    check: () => {
      if (!trusted) throw new DesktopError("denied")
    },
  })
  trusted = false
  await expect(pending).rejects.toThrow("denied")
  expect(readdirSync(options.folder)).toEqual([])
})

test.each(["symlink", "junction", "hardlink"])(
  "R09-AC1 %s를 따라가거나 일반 파일로 취급하지 않는다",
  async (kind) => {
    const { cwd, base, git, options } = setup()
    const target = join(base, "outside")
    mkdirSync(target)
    const data = join(target, "data")
    writeFileSync(data, "private")
    const path = join(cwd, "link")
    if (kind === "hardlink") linkSync(data, path)
    else if (kind === "junction") {
      symlinkSync(target, path, "junction")
      expect(lstatSync(path).isSymbolicLink()).toBe(true)
    } else {
      // 파일 symlink 권한이 없는 Windows에서도 Git의 symlink 표기는 실제로 검증한다.
      try {
        symlinkSync(data, path, "file")
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EPERM")) throw error
        writeFileSync(path, "../outside/data")
        const id = git(cwd, "hash-object", "-w", "--no-filters", "--", "link")
        git(cwd, "update-index", "--add", "--cacheinfo", `120000,${id},link`)
      }
    }
    if (kind === "symlink" && lstatSync(path).isFile())
      expect((await capture(options)).entries.get("link")).toMatchObject(blocked)
    else await expect(capture(options)).rejects.toThrow("denied")
    expect(readFileSync(data, "utf8")).toBe("private")
  },
)

test.each(["LONGFI~1.TXT", "LongfileName.TXT"])(
  "R09-AC1 인덱스의 별칭 %s을 실제 파일과 혼동하지 않는다",
  async (alias) => {
    const { cwd, git, options } = setup()
    const name = "LongFilename.txt"
    writeFileSync(join(cwd, name), "data")
    const id = git(cwd, "hash-object", "-w", "--no-filters", "--", name)
    git(cwd, "update-index", "--add", "--cacheinfo", `100644,${id},${alias}`)
    await expect(capture(options)).rejects.toThrow("unsupported")
  },
)

test("R09-AC1 HOME 생략·격리 양쪽에서 설치본의 .doc 속성을 적용하지 않는다", async () => {
  const { cwd, base, options } = setup()
  const name = "guide.doc"
  writeFileSync(join(cwd, name), "plain")
  const { executable, args, options: command } = gitCommand(cwd)
  for (const home of [undefined, join(base, "home")]) {
    const output = execFileSync(
      executable,
      [...args, "-c", "core.attributesFile=/dev/null", "check-attr", "-z", "diff", "--", name],
      {
        ...command,
        env: { ...command.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home },
      },
    )
    expect(output.toString()).toBe(`${name}\0diff\0unspecified\0`)
  }
  expect((await capture(options)).entries.get(name)?.changes).toEqual({ untracked: true })
})

test("R09-AC1 무시된 출력 폴더의 링크·내부 저장소·변경은 비교에 관여하지 않는다", async () => {
  const { base, cwd, git, options } = setup()
  const generated = join(cwd, "src", "out")
  const target = join(base, "outside")
  mkdirSync(generated, { recursive: true })
  mkdirSync(target)
  writeFileSync(join(target, "private"), "outside")
  writeFileSync(join(cwd, "src", "f"), "original")
  writeFileSync(join(cwd, "src", ".gitignore"), "out/\nignored\n")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  symlinkSync(target, join(generated, "dep"), "junction")
  mkdirSync(join(generated, ".git"))
  linkSync(join(target, "private"), join(cwd, "src", "ignored"))
  writeFileSync(join(cwd, "src", "f"), "edited")
  writeFileSync(join(cwd, "src", "new"), "untracked")
  const pending = capture(options)
  writeFileSync(join(generated, "cache"), "changed")
  const { entries } = await pending
  expect(Array.from(entries.keys()).sort()).toEqual(["src/.gitignore", "src/f", "src/new"])
  expect(entries.get("src/f")?.changes).toEqual({ unstaged: "modified" })
  expect(entries.get("src/new")?.changes).toEqual({ untracked: true })
  expect(readFileSync(join(target, "private"), "utf8")).toBe("outside")
  expect(readFileSync(join(generated, "cache"), "utf8")).toBe("changed")
})

test("R09-AC1 인덱스에서만 제거한 파일은 무시 규칙과 디스크 부재를 혼동하지 않는다", async () => {
  const { cwd, git, options } = setup()
  for (const path of ["removed", "keep", "tracked"]) writeFileSync(join(cwd, path), "original")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  git(cwd, "rm", "-q", "--cached", "keep", "removed")
  writeFileSync(join(cwd, ".gitignore"), "keep\n")
  rmSync(join(cwd, "removed"))
  rmSync(join(cwd, "tracked"))
  const { entries } = await capture(options)
  expect(entries.get("removed")).toMatchObject({
    index: null,
    work: null,
    changes: { staged: "deleted" },
  })
  expect(entries.get("keep")?.work?.bytes.toString()).toBe("original")
  expect(entries.get("keep")?.changes).toEqual({ staged: "deleted" })
  expect(entries.get("tracked")?.changes).toEqual({ unstaged: "deleted" })
})

test("R09-AC1 특수 상태는 clean으로 보고하지 않고 작업 사본과 저장소를 보존한다", async () => {
  const { cwd, git, options } = setup()
  const path = join(cwd, "f")
  writeFileSync(path, "normal")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  const id = git(cwd, "rev-parse", ":f")
  const lock = join(cwd, ".git", "index.lock")
  writeFileSync(lock, "owner")
  await expect(capture(options)).rejects.toThrow("conflict")
  expect(readFileSync(lock, "utf8")).toBe("owner")
  rmSync(lock)
  for (const bytes of [Buffer.from([0, 255]), Buffer.alloc(1024 * 1024 + 1)]) {
    writeFileSync(path, bytes)
    const before = hashes(cwd)
    expect((await capture(options)).entries.get("f")).toMatchObject(blocked)
    expect(hashes(cwd)).toEqual(before)
  }
  writeFileSync(path, "normal")
  git(cwd, "update-index", "--add", "--cacheinfo", `120000,${id},link`)
  const before = hashes(cwd)
  expect((await capture(options)).entries.get("link")).toMatchObject(blocked)
  expect(hashes(cwd)).toEqual(before)
})
