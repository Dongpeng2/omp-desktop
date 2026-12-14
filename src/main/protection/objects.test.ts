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
import { expect, onTestFinished, test } from "vitest"
import { inspectRoot } from "../paths"
import { objectHelper } from "./object-helper.fixture"
import { Objects, safeFile, scan } from "./objects"

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-objects-")))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const userData = join(base, "앱")
  const work = join(base, "작업")
  mkdirSync(userData)
  mkdirSync(work)
  return {
    base,
    userData,
    work,
    root: inspectRoot(work),
    objects: new Objects(userData, objectHelper),
  }
}

test("R10-AC1 동일한 원본은 덮어쓰지 않고 재시작 후에도 해시로 검증해 읽는다", async () => {
  const { userData, objects } = fixture()
  const bytes = Buffer.from("abc")
  const hash = await objects.put(bytes)
  expect(hash).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  const path = join(userData, "checkpoint-objects", hash)
  const first = lstatSync(path, { bigint: true })
  const reopened = new Objects(userData, objectHelper)
  expect(await reopened.put(bytes)).toBe(hash)
  expect(await reopened.get(hash)).toEqual(bytes)
  expect(lstatSync(path, { bigint: true })).toMatchObject({
    ino: first.ino,
    mtimeNs: first.mtimeNs,
    nlink: 1n,
    size: 3n,
  })
})

test("R10-AC1 같은 객체 폴더가 교체된 사용자 데이터 아래로 이동해도 기존 권한을 재사용하지 않는다", async () => {
  const { base, userData, objects } = fixture()
  const bytes = Buffer.from("사본")
  const hash = await objects.put(bytes)
  const old = join(base, "old")
  const directory = objects.directory
  renameSync(userData, old)
  mkdirSync(userData)
  renameSync(join(old, "checkpoint-objects"), directory)
  await expect(objects.get(hash)).rejects.toThrow("conflict")
  await expect(objects.put(bytes)).rejects.toThrow("conflict")
  const alias = join(base, "alias")
  symlinkSync(userData, alias, "junction")
  expect(() => new Objects(alias, objectHelper)).toThrow()
})

test("R10·R17 보호 중 내용이 바뀌어도 확정 폴더에는 불완전한 파일이나 별칭이 남지 않는다", async () => {
  const { objects, userData } = fixture()
  const bytes = Buffer.from("original")
  const interrupted = objects.put(bytes)
  bytes.fill(0)
  await expect(interrupted).rejects.toThrow("conflict")
  expect(readdirSync(objects.directory)).toEqual([])
  const reopened = new Objects(userData, objectHelper)
  const [a, b] = await Promise.all([objects.put(bytes), reopened.put(bytes)])
  expect(a).toBe(b)
  expect(readdirSync(reopened.directory)).toEqual([a])
  expect(lstatSync(join(reopened.directory, a)).nlink).toBe(1)
  expect(await reopened.get(a)).toEqual(bytes)
})

test("R10-AC1 게시 도중 선점된 이름을 덮지 않고 손상·별칭 원본을 거절한다", async () => {
  const { objects, base } = fixture()
  const bytes = Buffer.from("abc")
  const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  const path = join(objects.directory, hash)
  const pending = objects.put(bytes)
  writeFileSync(path, "xyz", { flag: "wx" })
  const occupant = lstatSync(path, { bigint: true })
  await expect(pending).rejects.toThrow("conflict")
  await expect(objects.put(bytes)).rejects.toThrow("conflict")
  await expect(objects.get(hash)).rejects.toThrow("conflict")
  expect(readFileSync(path, "utf8")).toBe("xyz")
  expect(lstatSync(path, { bigint: true }).ino).toBe(occupant.ino)
  writeFileSync(path, bytes)
  linkSync(path, join(base, "outside"))
  await expect(objects.get(hash)).rejects.toThrow("denied")
  await expect(objects.put(bytes)).rejects.toThrow("denied")
  for (const ref of [hash.toUpperCase(), `../${hash}`, `${hash}:stream`]) {
    await expect(objects.get(ref)).rejects.toThrow("invalid")
  }
})

test("R10-AC1 없는 새 이름도 검증된 부모 아래에서만 허용하고 경로 별칭과 저장소 경계를 거절한다", async () => {
  const { root, work, base } = fixture()
  const folder = join(work, "폴더")
  mkdirSync(folder)
  const file = join(folder, "ReadMe")
  writeFileSync(file, "abc")
  const parentIdentity = inspectRoot(folder).identity
  expect(await safeFile(root, "폴더/ReadMe")).toEqual({ path: file, parentIdentity })
  expect(await safeFile(root, "폴더/A\u030A")).toEqual({
    path: join(folder, "A\u030A"),
    parentIdentity,
  })
  const outside = join(base, "outside")
  mkdirSync(outside)
  symlinkSync(outside, join(work, "탈출"), "junction")
  linkSync(file, join(work, "링크"))
  for (const name of [
    "",
    "foo//bar",
    "../a",
    "폴더/.",
    "폴더/..",
    "폴더\\x",
    "C:/tmp",
    "D:tmp",
    "폴더/x:stream",
    "NUL.txt",
    "COM¹",
    "test.",
    "test ",
    ".git",
    ".GiT/logs",
    "폴더/.omp-desktop-12345678-1234-4234-9234-123456789abc.held",
    "없음/새파일",
    "탈출/x",
    "링크",
    "폴더/ReadMe",
  ]) {
    await expect(safeFile(root, name)).rejects.toMatchObject({
      code: expect.stringMatching(/^(invalid|denied|io)$/),
    })
  }
  writeFileSync(join(folder, ".git"), "gitdir: elsewhere")
  await expect(safeFile(root, "폴더/새파일")).rejects.toThrow("denied")
  renameSync(work, join(base, "old"))
  mkdirSync(work)
  await expect(safeFile(root, "새파일")).rejects.toThrow("stale")
})

test("R10-AC1 비Git 폴더의 빈 파일·부재를 구분하고 분해형 이름과 여러 청크 원시 바이트를 보존한다", async () => {
  const { root, work, objects } = fixture()
  const name = "A\u030A 한글 𐐀.bin"
  const path = join(work, name)
  expect(await objects.capture(root, name)).toEqual({ exists: false })
  writeFileSync(path, "")
  const empty = await objects.capture(root, name)
  expect(empty).toMatchObject({
    exists: true,
    size: 0,
    sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  })
  const bytes = Buffer.alloc(1024 * 1024 + 17, 0xff)
  bytes.write("한글\r\n", 1)
  bytes[bytes.length - 1] = 0
  writeFileSync(path, bytes)
  const stat = lstatSync(path, { bigint: true })
  const ref = await objects.capture(root, name)
  if (!ref.exists) throw new Error("missing")
  expect(ref).toMatchObject({
    identity: `${stat.dev}:${stat.ino}`,
    mode: Number(stat.mode),
    size: bytes.length,
  })
  writeFileSync(path, "수정")
  expect((await objects.get(ref.sha256)).equals(bytes)).toBe(true)
  expect(readFileSync(path, "utf8")).toBe("수정")
  await expect(objects.capture(root, name.replace("bin", "BIN"))).rejects.toThrow("denied")
})

test("R10-AC1 Git·비Git 전체의 무시·미추적 파일은 포함하고 정션·중첩 저장소·하드링크는 대상 정체와 사유만 기록한다", async () => {
  const { root, work, objects, base } = fixture()
  writeFileSync(join(work, ".gitignore"), "ignored\n")
  writeFileSync(join(work, "ignored"), "변경")
  const modules = join(work, "node_modules")
  mkdirSync(modules)
  writeFileSync(join(modules, "local"), "추가")
  const ordinary = await scan(root, objects)
  expect(ordinary.files.map((item) => item.relativePath)).toEqual([
    ".gitignore",
    "ignored",
    "node_modules/local",
  ])
  expect(ordinary.directories).toEqual([
    { relativePath: "node_modules", identity: inspectRoot(modules).identity },
  ])
  expect(ordinary.excluded).toEqual([])
  const nested = join(work, "nested")
  const hidden = join(base, "outside")
  for (const folder of [join(work, ".git"), nested, hidden]) {
    mkdirSync(folder)
    writeFileSync(join(folder, "private"), "외부")
  }
  writeFileSync(join(nested, ".git"), "gitdir: elsewhere")
  symlinkSync(hidden, join(modules, "pkg"), "junction")
  linkSync(join(hidden, "private"), join(work, "linked"))
  const stage = ".omp-desktop-12345678-1234-4234-9234-123456789abc.stage"
  writeFileSync(join(work, stage), "reserved")
  const tree = await scan(root, objects)
  expect(tree.files).toEqual(ordinary.files)
  expect(tree.directories).toEqual(ordinary.directories)
  const expected = [
    [".git", "git"],
    [stage, "reserved"],
    ["linked", "link"],
    ["nested", "repository"],
    ["node_modules/pkg", "link"],
  ] as const
  expect(tree.excluded).toEqual(
    expected.map(([relativePath, reason]) => {
      const stat = lstatSync(join(work, relativePath), { bigint: true })
      return {
        relativePath,
        reason,
        identity: `${stat.dev}:${stat.ino}`,
        parentIdentity: relativePath.includes("/") ? inspectRoot(modules).identity : root.identity,
      }
    }),
  )
  for (const name of [
    ".git/private",
    stage,
    "linked",
    "nested/private",
    "node_modules/pkg/private",
  ]) {
    await expect(objects.capture(root, name)).rejects.toThrow("denied")
  }
})

test("R10-AC1 빈 폴더도 저장소와 중첩하거나 저장소가 바뀌면 보호 완료로 취급하지 않는다", async () => {
  const { base, userData, objects, root } = fixture()
  for (const unsafe of [base, userData, objects.directory]) {
    await expect(scan(inspectRoot(unsafe), objects)).rejects.toThrow("denied")
    await expect(objects.capture(inspectRoot(unsafe), "x")).rejects.toThrow("denied")
  }
  const directory = objects.directory
  renameSync(directory, join(base, "old"))
  mkdirSync(directory)
  await expect(scan(root, objects)).rejects.toThrow("conflict")
})

test("R10-AC1 캡처 중 같은 바이트의 파일 교체와 메타데이터 변경 모두 충돌로 남기고 외부본을 유지한다", async () => {
  const { base, root, work, objects } = fixture()
  const path = join(work, "원본")
  writeFileSync(path, "변경 전")
  const first = lstatSync(path, { bigint: true })
  const replacing = objects.capture(root, "원본")
  renameSync(path, join(base, "old"))
  writeFileSync(path, "변경 전")
  const second = lstatSync(path, { bigint: true })
  expect(second.ino).not.toBe(first.ino)
  await expect(replacing).rejects.toThrow("conflict")
  const editing = objects.capture(root, "원본")
  writeFileSync(path, "변경 후")
  utimesSync(path, 1234567, 1234567)
  const edited = lstatSync(path, { bigint: true })
  expect(edited).toMatchObject({ ino: second.ino, size: second.size })
  expect(edited.mtimeNs).not.toBe(second.mtimeNs)
  await expect(editing).rejects.toThrow("conflict")
  expect(readFileSync(path, "utf8")).toBe("변경 후")
})

test("R10-AC1 .git 없는 서브모듈도 인덱스 경계에서 멈추고 기존·부재와 대소문자 충돌을 구별한다", async () => {
  const { work, root, objects } = fixture()
  const parent = join(work, "libs")
  const nested = join(parent, "Package")
  mkdirSync(nested, { recursive: true })
  writeFileSync(join(nested, "private"), "별도 저장소")
  writeFileSync(join(parent, "local"), "보호")
  const tree = await scan(root, objects, ["libs/Package", "libs/absent", "missing/other"])
  expect(tree.files.map((item) => item.relativePath)).toEqual(["libs/local"])
  expect(tree.directories.map((item) => item.relativePath)).toEqual(["libs"])
  const parentIdentity = inspectRoot(parent).identity
  expect(tree.excluded).toEqual([
    {
      relativePath: "libs/Package",
      reason: "repository",
      parentIdentity,
      identity: inspectRoot(nested).identity,
    },
    { relativePath: "libs/absent", reason: "repository", parentIdentity, identity: null },
    { relativePath: "missing/other", reason: "repository", parentIdentity: null, identity: null },
  ])
  for (const link of ["libs/package", "Libs/Package", "libs/../x", ".git/x"]) {
    await expect(scan(root, objects, [link])).rejects.toMatchObject({
      code: expect.stringMatching(/^(denied|invalid|conflict)$/),
    })
  }
})

test("R10-AC1 실제 대체 문자와 조합형·분해형 철자를 구별해 보존하며 재수집 시 손상된 내용은 거절한다", async () => {
  const { work, objects, root } = fixture()
  const names = ["A\u030A", "\u00C5", "\uFFFD"]
  for (const name of names) writeFileSync(join(work, name), name)
  const result = await scan(root, objects)
  expect(result.files.map((item) => item.relativePath)).toEqual(names)
  for (const { file, relativePath } of result.files) {
    if (!file.exists) throw new Error("missing")
    expect((await objects.get(file.sha256)).toString()).toBe(relativePath)
    if (relativePath === "\uFFFD") writeFileSync(join(objects.directory, file.sha256), "bad")
  }
  await expect(scan(root, objects)).rejects.toThrow("conflict")
})
