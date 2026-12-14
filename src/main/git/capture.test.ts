import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { capture } from "./capture"
import { gitCommand } from "./command"
import { Review } from "./review"

function setup(format = "sha1") {
  const base = realpathSync.native(mkdtempSync(join(process.cwd(), ".capture-")))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, "본체")
  const home = join(base, "home")
  const folder = join(base, "private")
  for (const path of [cwd, home, folder]) mkdirSync(path)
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

function reviewCase() {
  const { cwd, base, git, options } = setup()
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

async function listed() {
  const { file, base, before, changes, link, options } = reviewCase()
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
  ).toEqual({ before: null, after: { text: "", mode: "100644" }, blocks: [] })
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
