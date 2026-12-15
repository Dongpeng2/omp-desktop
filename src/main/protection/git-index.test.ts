import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  linkSync,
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
import { expect, onTestFinished, test } from "vitest"
import { gitCommand } from "../git/command"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { captureIndex, inspectIndex, verifyCandidate } from "./git-index"
import { objectHelper } from "./object-helper.fixture"
import { Objects } from "./objects"
import { indexRef } from "./types"

function candidateFixture(format: "sha1" | "sha256") {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-candidate-")))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const { executable, args, options } = gitCommand(cwd)
  const run = (command: string[], input?: string) =>
    execFileSync(
      executable,
      [
        ...args,
        "--literal-pathspecs",
        "--no-replace-objects",
        "-c",
        "core.ignorecase=false",
        ...command,
      ],
      { ...options, input, encoding: "utf8", timeout: 5000 },
    ).trimEnd()
  run(["init", "-q", "--template=", `--object-format=${format}`])
  const index = () => readFileSync(join(cwd, ".git", "index"))
  const update = (path: string, mode: string, oid: string) => {
    run(["update-index", "-z", "--index-info"], `${mode} ${oid}\t${path}\0`)
    return index()
  }
  return { cwd, run, index, update }
}

test("R09-AC1 새 인덱스에는 지정한 일반 파일과 모드·OID만 허용한다", () => {
  const { update, run } = candidateFixture("sha1")
  const path = "-한글 [a].txt"
  const desired = { mode: "100755", oid: run(["hash-object", "--no-filters", "--stdin"], "") }
  const added = update(path, desired.mode, desired.oid)
  verifyCandidate(undefined, added, "sha1", path, desired)
  for (const wrong of [{ ...desired, mode: "100644" }, { ...desired, oid: "1".repeat(40) }, null])
    expect(() => verifyCandidate(undefined, added, "sha1", path, wrong)).toThrow("conflict")
  expect(() => verifyCandidate(undefined, added, "sha1", "other", desired)).toThrow("conflict")
})

function signed(body: Buffer, format: "sha1" | "sha256" = "sha1") {
  return Buffer.concat([body, createHash(format).update(body).digest()])
}

test("R09-AC1 SHA-256 교체·제거 시 다른 파일의 stat·경로·OID와 세 표시를 바이트 단위로 보존한다", () => {
  const { cwd, run, index, update } = candidateFixture("sha256")
  for (const path of ["assume", "intent", "selected", "skip"]) writeFileSync(join(cwd, path), "old")
  run(["add", "--", "assume", "selected", "skip"])
  run(["add", "-N", "--", "intent"])
  run(["update-index", "--assume-unchanged", "--", "assume"])
  run(["update-index", "--skip-worktree", "--", "skip"])
  const original = index()
  const desired = { mode: "100755", oid: run(["hash-object", "--no-filters", "--stdin"], "new") }
  const replaced = update("selected", desired.mode, desired.oid)
  const removed = update("selected", "0", "0".repeat(64))
  verifyCandidate(original, replaced, "sha256", "selected", desired)
  verifyCandidate(original, removed, "sha256", "selected", null)
  // SHA-256 v3: 첫 항목 stat·OID·assume·경로와 마지막 항목의 skip 표시.
  for (const offset of [12, 52, 84, 86, replaced.lastIndexOf("skip") - 2]) {
    const body = Buffer.from(replaced.subarray(0, -32))
    body.writeUInt8(body.readUInt8(offset) ^ (offset === 84 ? 0x80 : 1), offset)
    expect(() =>
      verifyCandidate(original, signed(body, "sha256"), "sha256", "selected", desired),
    ).toThrow(DesktopError)
  }
})

test("R09-AC1 유일한 추가 예정 파일을 Stage하면 v2로 낮추고 대상의 stat·특수 표시·충돌은 허용하지 않는다", () => {
  const { cwd, run, index, update } = candidateFixture("sha1")
  const path = "item"
  writeFileSync(join(cwd, path), "content")
  run(["add", "-N", "--", path])
  const original = index()
  const desired = { mode: "100644", oid: run(["hash-object", "--no-filters", "--", path]) }
  const candidate = update(path, desired.mode, desired.oid)
  expect(original.readUInt32BE(4)).toBe(3)
  expect(candidate.readUInt32BE(4)).toBe(2)
  verifyCandidate(original, candidate, "sha1", path, desired)

  const verify = (bytes: Buffer) => verifyCandidate(original, bytes, "sha1", path, desired)
  for (const [offset, byte] of [
    [7, 3],
    [7, 4],
    [12, 1],
    [72, 0x80],
    [72, 0x10],
  ] as const) {
    const body = Buffer.from(candidate.subarray(0, -20))
    body.writeUInt8(byte, offset)
    expect(() => verify(signed(body))).toThrow(DesktopError)
  }
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    run(["update-index", flag, "--", path])
    const flagged = index()
    expect(() => verify(flagged)).toThrow(DesktopError)
    expect(() => verifyCandidate(flagged, candidate, "sha1", path, desired)).toThrow(DesktopError)
    run(["update-index", flag.replace("--", "--no-"), "--", path])
  }
  const empty = run(["hash-object", "--no-filters", "--stdin"], "")
  expect(() =>
    verifyCandidate(undefined, original, "sha1", path, { ...desired, oid: empty }),
  ).toThrow(DesktopError)
})

test("R09-AC1 상위 경로의 Windows 별칭과 파일·디렉터리 충돌에 따른 묵시적 제거를 거부한다", () => {
  const { update } = candidateFixture("sha1")
  const desired = { mode: "100644", oid: "ab".repeat(20) }
  const original = update("dir/old", desired.mode, desired.oid)
  const added = update("dir/new", desired.mode, desired.oid)
  verifyCandidate(original, added, "sha1", "dir/new", desired)
  for (const name of ["Dir/new", "dir/OLD", "dir/NUL", "GIT~1/a"]) {
    const body = Buffer.from(added.subarray(0, -20))
    body.write(name, body.indexOf("dir/new"))
    expect(() => verifyCandidate(original, signed(body), "sha1", name, desired)).toThrow(
      DesktopError,
    )
  }
  const collision = update("dir", desired.mode, desired.oid)
  expect(() => verifyCandidate(added, collision, "sha1", "dir", desired)).toThrow("conflict")
  const nested = update("dir/file", desired.mode, desired.oid)
  expect(() => verifyCandidate(collision, nested, "sha1", "dir/file", desired)).toThrow("conflict")
})

test("R09-AC1 Git TREE의 대상 조상만 무효화하고 다른 하위 트리와 확장 유무를 보존한다", () => {
  const { cwd, run, index, update } = candidateFixture("sha1")
  for (const dir of ["a/deep", "b"]) {
    mkdirSync(join(cwd, dir), { recursive: true })
    writeFileSync(join(cwd, dir, "file"), "original")
  }
  run(["add", "--", "a", "b"])
  const uncached = index()
  run(["write-tree"])
  const original = index()
  const desired = { mode: "100755", oid: run(["hash-object", "--no-filters", "--stdin"], "after") }
  const path = "a/deep/file"
  const candidate = update(path, desired.mode, desired.oid)
  verifyCandidate(original, candidate, "sha1", path, desired)

  const tree = candidate.indexOf("TREE")
  const sibling = candidate.indexOf("b\0" + "1 0\n", tree)
  expect(sibling).toBeGreaterThan(tree)
  const entries = candidate.subarray(0, tree)
  const stale = signed(Buffer.concat([entries, original.subarray(original.indexOf("TREE"), -20)]))
  const forged = Buffer.from(candidate.subarray(0, -20))
  forged.writeUInt8(forged.readUInt8(sibling + 6) ^ 1, sibling + 6)
  for (const invalid of [signed(entries), stale, signed(forged)])
    expect(() => verifyCandidate(original, invalid, "sha1", path, desired)).toThrow(DesktopError)
  expect(() => verifyCandidate(uncached, candidate, "sha1", path, desired)).toThrow(DesktopError)
  const removed = update(path, "0", "0".repeat(40))
  verifyCandidate(candidate, removed, "sha1", path, null)
  function alias(bytes: Buffer) {
    const body = Buffer.from(bytes.subarray(0, -20))
    body.write("A", body.indexOf("a\0-1 ", body.indexOf("TREE")))
    return signed(body)
  }
  const oldAlias = alias(candidate)
  const newAlias = alias(removed)
  expect(() => verifyCandidate(oldAlias, newAlias, "sha1", path, null)).toThrow(DesktopError)
})

test("R09-AC1 양쪽에서 동일하게 위조한 SHA-256 TREE의 하위 OID·개수·중복 이름을 거절한다", () => {
  const { cwd, run, index, update } = candidateFixture("sha256")
  for (const dir of ["a", "b"]) {
    mkdirSync(join(cwd, dir))
    writeFileSync(join(cwd, dir, "file"), dir)
  }
  run(["add", "--", "a", "b"])
  run(["write-tree"])
  const original = index()
  const desired = { mode: "100644", oid: "ab".repeat(32) }
  const candidate = update("extra", desired.mode, desired.oid)
  verifyCandidate(original, candidate, "sha256", "extra", desired)
  function corrupt(bytes: Buffer, offset: number) {
    const body = Buffer.from(bytes.subarray(0, -32))
    const node = body.indexOf("b\0" + "1 0\n", body.indexOf("TREE"))
    expect(node).toBeGreaterThan(0)
    body.writeUInt8(
      offset === 0 ? 97 : offset === 2 ? 50 : body.readUInt8(node + offset) ^ 1,
      node + offset,
    )
    return signed(body, "sha256")
  }
  for (const offset of [6, 2, 0])
    expect(() =>
      verifyCandidate(
        corrupt(original, offset),
        corrupt(candidate, offset),
        "sha256",
        "extra",
        desired,
      ),
    ).toThrow(DesktopError)
})

test("R09-AC1 일반 파일의 완전 제거와 달리 추가 예정의 삭제·충돌 단계 해소·확장 손실은 허용하지 않는다", () => {
  const { cwd, run, index, update } = candidateFixture("sha1")
  const path = "item"
  writeFileSync(join(cwd, path), "")
  run(["add", "-N", "--", path])
  const intent = index()
  const oid = run(["hash-object", "--no-filters", "--stdin"], "")
  const regular = update(path, "100644", oid)
  const removed = update(path, "0", "0".repeat(40))
  verifyCandidate(intent, regular, "sha1", path, { oid, mode: "100644" })
  verifyCandidate(regular, removed, "sha1", path, null)
  expect(() => verifyCandidate(intent, removed, "sha1", path, null)).toThrow(DesktopError)
  expect(() => verifyCandidate(removed, removed, "sha1", path, null)).toThrow(DesktopError)
  const conflict = Buffer.from(regular.subarray(0, -20))
  conflict.writeUInt8(0x20, 72)
  expect(() => verifyCandidate(signed(conflict), removed, "sha1", path, null)).toThrow(DesktopError)
  for (const type of ["link", "sdir", "REUC", "UNTR", "FSMN", "EOIE", "IEOT", "TEST"]) {
    const body = Buffer.concat([regular.subarray(0, -20), Buffer.from(type), Buffer.alloc(4)])
    expect(() => verifyCandidate(signed(body), removed, "sha1", path, null)).toThrow(DesktopError)
  }
})

test("R09-AC1 Git이 이름 바이트 길이부터 정렬한 TREE를 양쪽에서 뒤집어도 거절한다", () => {
  const { cwd, run, index, update } = candidateFixture("sha1")
  for (const dir of ["aa", "z"]) {
    mkdirSync(join(cwd, dir))
    writeFileSync(join(cwd, dir, "file"), dir)
  }
  run(["add", "--", "aa", "z"])
  run(["write-tree"])
  const original = index()
  const desired = { mode: "100644", oid: "12".repeat(20) }
  const candidate = update("extra", desired.mode, desired.oid)
  verifyCandidate(original, candidate, "sha1", "extra", desired)
  function swapped(bytes: Buffer) {
    const tree = bytes.indexOf("TREE")
    const first = bytes.indexOf("z\0", tree)
    const second = bytes.indexOf("aa\0", tree)
    expect(second).toBeGreaterThan(first)
    return signed(
      Buffer.concat([
        bytes.subarray(0, first),
        bytes.subarray(second, -20),
        bytes.subarray(first, second),
      ]),
    )
  }
  const invalid = swapped(original)
  const updated = swapped(candidate)
  expect(() => verifyCandidate(invalid, updated, "sha1", "extra", desired)).toThrow(DesktopError)
})

function git(cwd: string, command: string | Buffer, ...args: string[]) {
  if (typeof command === "string") args.unshift(command)
  return execFileSync(
    process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    {
      cwd,
      input: Buffer.isBuffer(command) ? command : undefined,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
      },
    },
  )
    .toString()
    .trimEnd()
}

function setup() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-index-")))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = join(dir, "한글 Project")
  const data = join(dir, "private")
  mkdirSync(cwd)
  mkdirSync(data)
  return { dir, cwd, root: inspectRoot(cwd), objects: new Objects(data, objectHelper) }
}

test("R08-AC3 승인 전에는 파일과 인덱스의 복구 사본 없이 같은 인덱스 기준만 읽는다", async () => {
  const { root, cwd, objects } = setup()
  await expect(inspectIndex(root, undefined, objects)).resolves.toEqual({ git: false })
  git(cwd, "init", "-q")
  await expect(inspectIndex(root, undefined, objects)).rejects.toThrow("denied")
  expect(await inspectIndex(root, root, objects)).toMatchObject({
    git: true,
    index: { exists: false },
  })
  writeFileSync(join(cwd, "f"), "staged")
  git(cwd, "add", ".")
  const path = join(cwd, ".git", "index")
  const bytes = readFileSync(path)
  const version = await inspectIndex(root, root, objects)
  expect(readdirSync(objects.directory)).toEqual([])
  expect(readFileSync(path)).toEqual(bytes)
  const ref = await captureIndex(root, root, objects)
  if (!ref.git) throw new Error("missing index")
  expect(version).toEqual({
    git: true,
    commonIdentity: ref.commonIdentity,
    adminIdentity: ref.adminIdentity,
    index: ref.index,
  })
  writeFileSync(path, Buffer.concat([bytes, Buffer.alloc(1)]))
  await expect(inspectIndex(root, root, objects)).rejects.toThrow("io")
})

test("R10-AC1 상위 저장소를 추론하지 않고 루트에 Git이 생기면 비Git 기준을 거절한다", async () => {
  const { dir, root, cwd, objects } = setup()
  git(dir, "init", "-q")
  await expect(captureIndex(root, undefined, objects)).resolves.toEqual({ git: false })
  git(cwd, "init", "-q")
  await expect(captureIndex(root, undefined, objects)).rejects.toThrow("denied")
})

test("R10-AC1 최초 커밋 전 인덱스 부재와 커밋 후 사라진 인덱스를 구별한다", async () => {
  const { root, cwd, objects } = setup()
  git(cwd, "init", "-q", "-b", "main")
  expect(indexRef.parse(await captureIndex(root, root, objects))).toMatchObject({
    git: true,
    index: { exists: false },
    entries: [],
  })
  git(cwd, "commit", "-qm", "initial", "--allow-empty")
  rmSync(join(cwd, ".git", "index"), { force: true })
  await expect(captureIndex(root, root, objects)).rejects.toThrow("conflict")
})

test("R10-AC2 부분 Stage 원본과 바이너리를 필터 없이 보존하고 인덱스와 작업 사본은 그대로 둔다", async () => {
  const { root, cwd, objects } = setup()
  git(cwd, "init", "-q", "-b", "main")
  const path = join(cwd, "한 글")
  writeFileSync(path, "base")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  const staged = Buffer.from("수정\r\n두 줄\r\n")
  const binary = Buffer.from([0, 255, 0, 10, 13])
  writeFileSync(path, staged)
  writeFileSync(join(cwd, "bin"), binary)
  git(cwd, "add", ".")
  writeFileSync(path, "unstaged")
  writeFileSync(join(cwd, ".gitattributes"), "* filter=probe\n")
  git(cwd, "config", "filter.probe.smudge", "echo bad > ran")
  git(cwd, "config", "filter.probe.clean", "echo bad > ran")
  const index = join(cwd, ".git", "index")
  const before = readFileSync(index)
  const ref = indexRef.parse(await captureIndex(root, root, objects))
  if (!ref.git || !ref.index.exists) throw new Error("missing index")
  expect(await objects.get(ref.index.sha256)).toEqual(before)
  expect(ref.entries).toEqual(
    ["bin", "한 글"].map((relativePath) => ({
      relativePath,
      stage: 0,
      mode: "100644",
      oid: git(cwd, "rev-parse", `:${relativePath}`),
      blob: expect.any(String),
    })),
  )
  expect(await objects.get(ref.entries[0]?.blob ?? "")).toEqual(binary)
  expect(await objects.get(ref.entries[1]?.blob ?? "")).toEqual(staged)
  expect(existsSync(join(cwd, "ran"))).toBe(false)
  expect(readFileSync(index)).toEqual(before)
  expect(readFileSync(path, "utf8")).toBe("unstaged")
})

test("R10-AC1 연결한 Worktree의 인덱스만 보존하고 위조된 관리 포인터와 역참조를 거절한다", async () => {
  const { dir, root, cwd, objects } = setup()
  git(cwd, "init", "-q", "-b", "main")
  writeFileSync(join(cwd, "f"), "main")
  git(cwd, "add", ".")
  git(cwd, "commit", "-qm", "initial")
  const target = join(dir, "다른 작업")
  git(cwd, "worktree", "add", "-qb", "branch", target)
  const linked = inspectRoot(target)
  writeFileSync(join(target, "f"), "linked")
  git(target, "add", ".")
  const admin = git(target, "rev-parse", "--absolute-git-dir")
  const index = readFileSync(join(admin, "index"))
  const ref = await captureIndex(linked, root, objects)
  if (!ref.git || !ref.index.exists) throw new Error("missing index")
  expect(ref.adminIdentity).toBe(inspectRoot(admin).identity)
  expect(ref.commonIdentity).toBe(inspectRoot(join(cwd, ".git")).identity)
  expect(await objects.get(ref.index.sha256)).toEqual(index)
  expect(await objects.get(ref.entries[0]?.blob ?? "")).toEqual(Buffer.from("linked"))
  const backlink = join(admin, "gitdir")
  const previous = readFileSync(backlink)
  writeFileSync(backlink, join(cwd, ".git"))
  await expect(captureIndex(linked, root, objects)).rejects.toThrow("denied")
  writeFileSync(backlink, previous)
  writeFileSync(join(admin, "commondir"), dir)
  await expect(captureIndex(linked, root, objects)).rejects.toThrow("denied")
  writeFileSync(join(admin, "commondir"), "../..\n")
  rmSync(join(target, ".git"))
  writeFileSync(join(target, ".git"), `gitdir: ${join(dir, "foreign")}\n`)
  await expect(captureIndex(linked, root, objects)).rejects.toThrow("denied")
})

test("R10-AC1 Git 경계가 없거나 잠금·병합·분할 인덱스가 있으면 진행하지 않는다", async () => {
  const { root, cwd, objects } = setup()
  await expect(captureIndex(root, root, objects)).rejects.toThrow("denied")
  git(cwd, "init", "-q")
  const admin = join(cwd, ".git")
  for (const operation of ["index.lock", "MERGE_HEAD", "rebase-apply", "CHERRY_PICK_HEAD"]) {
    const marker = join(admin, operation)
    writeFileSync(marker, "active")
    await expect(captureIndex(root, root, objects)).rejects.toThrow("conflict")
    rmSync(marker)
  }
  writeFileSync(join(cwd, "a"), "stage")
  git(cwd, "add", ".")
  git(cwd, "update-index", "--split-index")
  const index = join(admin, "index")
  const before = readFileSync(index)
  await expect(captureIndex(root, root, objects)).rejects.toThrow("unsupported")
  expect(readFileSync(index)).toEqual(before)
})

test("R10-AC1 저장소 밖 설정·객체 참조와 검증 불가한 Git 설정을 거부한다", async () => {
  const { root, cwd, dir, objects } = setup()
  git(cwd, "init", "-q")
  const admin = join(cwd, ".git")
  const config = join(admin, "config")
  const valid = readFileSync(config, "utf8")
  for (const extra of [
    "[include]\n path = ../../elsewhere",
    '[includeIf "gitdir:**"]\n path = ../../elsewhere',
    "[core]\n worktree = ../elsewhere",
    "[core]\n splitIndex = true",
    "[core]\n bare = true",
    "[extensions]\n worktreeConfig = true",
  ]) {
    writeFileSync(config, `${valid}${extra}\n`)
    await expect(captureIndex(root, root, objects)).rejects.toThrow("unsupported")
  }
  writeFileSync(config, valid)
  writeFileSync(join(admin, "objects", "info", "alternates"), dir)
  await expect(captureIndex(root, root, objects)).rejects.toThrow("unsupported")
})

test("R10-AC1 인덱스와 Git 객체의 하드링크·상위 정션을 거부한다", async () => {
  const { root, cwd, dir, objects } = setup()
  git(cwd, "init", "-q")
  writeFileSync(join(cwd, "a"), "linked")
  git(cwd, "add", ".")
  const oid = git(cwd, "rev-parse", ":a")
  const admin = join(cwd, ".git")
  const fanout = join(admin, "objects", oid.slice(0, 2))
  const alias = join(dir, "alias")
  for (const path of [join(admin, "index"), join(fanout, oid.slice(2))]) {
    linkSync(path, alias)
    await expect(captureIndex(root, root, objects)).rejects.toThrow("denied")
    rmSync(alias)
  }
  for (const path of [fanout, join(admin, "objects", "pack")]) {
    renameSync(path, alias)
    symlinkSync(alias, path, "junction")
    await expect(captureIndex(root, root, objects)).rejects.toThrow("denied")
    rmSync(path)
    renameSync(alias, path)
  }
})

test("R10-AC1 SHA-256 충돌 각 단계의 내용과 제외된 서브모듈 OID를 개별 보존한다", async () => {
  const { root, cwd, objects } = setup()
  git(cwd, "init", "-q", "--object-format=sha256")
  const blobs = [Buffer.alloc(0), Buffer.alloc(160_000, 17), Buffer.from("theirs")]
  const ids = blobs.map((bytes) => git(cwd, bytes, "hash-object", "-w", "--stdin"))
  const modules = "ab".repeat(32)
  const records = ids.map((oid, i) => `${i === 1 ? "100755" : "100644"} ${oid} ${i + 1}\tfile`)
  records.push(`160000 ${modules} 0\tmodule`)
  git(cwd, Buffer.from(`${records.join("\0")}\0`), "update-index", "-z", "--index-info")
  const ref = await captureIndex(root, root, objects)
  if (!ref.git) throw new Error("missing index")
  expect(ref.entries).toEqual([
    ...ids.map((oid, i) => ({
      relativePath: "file",
      stage: i + 1,
      mode: i === 1 ? "100755" : "100644",
      oid,
      blob: expect.any(String),
    })),
    { relativePath: "module", stage: 0, mode: "160000", oid: modules },
  ])
  for (const [i, bytes] of blobs.entries())
    expect((await objects.get(ref.entries[i]?.blob ?? "")).equals(bytes)).toBe(true)
})

test("R10-AC1 대소문자 별칭과 Windows에서 사용할 수 없는 Git 파일명은 기준으로 삼지 않는다", async () => {
  const { root, cwd, objects } = setup()
  git(cwd, "init", "-q")
  const oid = git(cwd, Buffer.from("bytes"), "hash-object", "-w", "--stdin")
  const index = join(cwd, ".git", "index")
  git(
    cwd,
    Buffer.from(`100644 ${oid} 0\tfile\0` + `100644 ${oid} 0\tFILE\0`),
    "update-index",
    "-z",
    "--index-info",
  )
  await expect(captureIndex(root, root, objects)).rejects.toThrow("unsupported")
  rmSync(index)
  // Windows Git은 이런 이름의 신규 등록을 무시하므로 동일 길이 경로를 가진 외부 인덱스를 구성한다.
  git(cwd, "update-index", "--add", "--cacheinfo", `100644,${oid},opaque00`)
  const raw = readFileSync(index)
  const start = raw.indexOf("opaque00")
  for (const name of [Buffer.from("NUL.txtx"), Buffer.from("x:stream"), Buffer.alloc(8, 255)]) {
    name.copy(raw, start)
    createHash("sha1")
      .update(raw.subarray(0, -20))
      .digest()
      .copy(raw, raw.length - 20)
    writeFileSync(index, raw)
    await expect(captureIndex(root, root, objects)).rejects.toThrow(
      name[0] === 255 ? "io" : "unsupported",
    )
  }
})

test("R10-AC3 보존 중 인덱스를 바꾸고 같은 바이트로 되돌려도 기준 확정을 거절한다", async () => {
  const { root, cwd, dir } = setup()
  git(cwd, "init", "-q")
  writeFileSync(join(cwd, "a"), "old")
  git(cwd, "add", ".")
  const path = join(cwd, ".git", "index")
  const before = readFileSync(path)
  class ConcurrentEdit extends Objects {
    override async put(bytes: Uint8Array) {
      const hash = await super.put(bytes)
      if (before.equals(bytes)) {
        writeFileSync(path, "external")
        writeFileSync(path, before)
        utimesSync(path, 1, 1)
      }
      return hash
    }
  }
  await expect(
    captureIndex(root, root, new ConcurrentEdit(join(dir, "private"), objectHelper)),
  ).rejects.toThrow("conflict")
  expect(readFileSync(path)).toEqual(before)
})

test("R10-AC1 Git 교체 참조 대신 실제 Stage blob을 보존하고 객체 누락·인덱스 손상은 거절한다", async () => {
  const { root, cwd, objects } = setup()
  git(cwd, "init", "-q")
  writeFileSync(join(cwd, "a"), "original")
  git(cwd, "add", ".")
  const original = git(cwd, "rev-parse", ":a")
  const replacement = git(cwd, Buffer.from("other"), "hash-object", "-w", "--stdin")
  git(cwd, "replace", original, replacement)
  const result = await captureIndex(root, root, objects)
  if (!result.git) throw new Error("missing index")
  expect(await objects.get(result.entries[0]?.blob ?? "")).toEqual(Buffer.from("original"))
  const index = join(cwd, ".git", "index")
  const before = readFileSync(index)
  writeFileSync(index, Buffer.concat([before, Buffer.alloc(1)]))
  await expect(captureIndex(root, root, objects)).rejects.toThrow("io")
  writeFileSync(index, before)
  rmSync(join(cwd, ".git", "objects", original.slice(0, 2), original.slice(2)))
  await expect(captureIndex(root, root, objects)).rejects.toThrow("io")
  expect(readFileSync(index)).toEqual(before)
})

test("R10-AC1 보호 저장소와 겹치는 Git 루트는 보호 쓰기 전 거부한다", async () => {
  const { root, cwd } = setup()
  git(cwd, "init", "-q")
  const data = join(cwd, "profile")
  mkdirSync(data)
  await expect(captureIndex(root, root, new Objects(data, objectHelper))).rejects.toThrow("denied")
})

test("R10-AC1 빈 저장소라도 HEAD가 비정상 참조이면 보호하지 않는다", async () => {
  const { root, cwd, objects } = setup()
  git(cwd, "init", "-q")
  writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/../../other\n")
  await expect(captureIndex(root, root, objects)).rejects.toThrow("denied")
})
