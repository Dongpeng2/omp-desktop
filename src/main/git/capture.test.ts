import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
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
import { gitCommand } from "../worktrees"
import { capture } from "./capture"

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

test("R09-AC1 같은 원문도 인덱스·디스크 변환 지시가 있으면 clean으로 오인하지 않는다", async () => {
  const { cwd, git, options } = setup()
  writeFileSync(join(cwd, "f"), "a\n")
  writeFileSync(join(cwd, ".gitattributes"), "f filter=probe\n")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  writeFileSync(join(cwd, ".gitattributes"), "")
  await expect(capture(options)).rejects.toThrow("unsupported")
  git(cwd, "add", ".")
  writeFileSync(join(cwd, ".gitattributes"), "f text eol=crlf\n")
  await expect(capture(options)).rejects.toThrow("unsupported")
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
    const expected = kind === "symlink" && lstatSync(path).isFile() ? "unsupported" : "denied"
    await expect(capture(options)).rejects.toThrow(expected)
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
  writeFileSync(path, Buffer.from([0, 255]))
  await expect(capture(options)).rejects.toThrow("unsupported")
  writeFileSync(path, Buffer.alloc(1024 * 1024 + 1))
  await expect(capture(options)).rejects.toThrow("unsupported")
  writeFileSync(path, "normal")
  git(cwd, "update-index", "--add", "--cacheinfo", `120000,${id},link`)
  const before = hashes(cwd)
  await expect(capture(options)).rejects.toThrow("unsupported")
  expect(hashes(cwd)).toEqual(before)
})
