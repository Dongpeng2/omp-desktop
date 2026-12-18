import { execFileSync } from "node:child_process"
import { createHash, hash, randomUUID } from "node:crypto"
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { deflateSync, inflateSync } from "node:zlib"
import { beforeAll, expect, onTestFailed, test } from "vitest"
import { failurePhases } from "../../../tests/fixtures/failure-phases"
import { openDatabase, validate } from "../database"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { directory, file, location, read, stamp } from "../protection/git-index"
import { afterMutations, objectHelper, testMutation } from "../protection/object-helper.fixture"
import { Objects, safeFile } from "../protection/objects"
import { candidate } from "./candidate"
import { directGit } from "./candidate-oracle.fixture"
import { gitCommand, run } from "./command"
import { decodeRawIndex } from "./flags"
import { confirmIndexIntent, indexIntent } from "./index-intent"
import { source as gitSource, Review } from "./review"
import { acknowledgeStaging, prepareStaging, reopenStaging, stagingRecord } from "./staging-owner"
import { stagingReceipt } from "./staging-receipt"
import { startWriter, waitForWriters } from "./writer.fixture"

let base: string
let indexProbe: { path: string; sha256: string }
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-loose-probe-"))
  const output = join(base, "probe")
  const sha256 = execFileSync(
    process.execPath,
    ["scripts/build-mutation.mjs", output, "--index-probe"],
    {
      windowsHide: true,
      encoding: "utf8",
    },
  )
  indexProbe = { path: join(output, "mutation.exe"), sha256 }
})
afterMutations(async () => {
  await waitForWriters()
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 3 })
})

function git(root: string) {
  const stat = file(directGit)
  expect(stat.size).toBe(4383048n)
  expect(realpathSync.native(directGit)).toBe(directGit)
  expect(hash("sha256", read(directGit, stat))).toBe(
    "1a0043555d254618f2d56c936c3d9a1fbfb878bc878416a133c346bc7835eda9",
  )
  const { args, options } = gitCommand(root)
  args.push("--no-replace-objects", "-c", "gc.auto=0", "-c", "maintenance.auto=false")
  args.push(`--git-dir=${join(root, ".git")}`, `--work-tree=${root}`)
  const env = { ...options.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root }
  return { executable: directGit, args, options: { ...options, env } }
}

function snapshot(path: string) {
  const stat = file(path)
  const bytes = read(path, stat)
  return {
    identity: `${stat.dev}:${stat.ino}`,
    mtime: String(stat.mtimeNs / 100n + 116444736000000000n),
    sha256: hash("sha256", bytes),
    bytes,
  }
}

type Format = "sha1" | "sha256"
const work = Buffer.from("선택한 변경\n")
const old = Buffer.from("blob 4\0old\n")
const raw = Buffer.concat([Buffer.from(`blob ${work.length}\0`), work])
function object(root: string, oid: string) {
  return join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2))
}

function repository(format: Format) {
  const root = mkdtempSync(join(base, "root-"))
  const admin = join(root, ".git")
  mkdirSync(join(admin, "objects"), { recursive: true })
  mkdirSync(join(admin, "refs"), { recursive: true })
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n", { flag: "wx" })
  writeFileSync(
    join(admin, "config"),
    `[core]\nrepositoryformatversion=1\n[extensions]\nobjectformat=${format}\n`,
  )
  return { root, admin, index: join(admin, "index"), path: join(root, "edit") }
}

async function fixture(format: Format, reuse: boolean, freshen = false) {
  const { root, admin, index, path } = repository(format)
  const previous = hash(format, old)
  const target = object(root, hash(format, raw))
  const fan = dirname(target)
  mkdirSync(fan, { recursive: true })
  if (reuse && !freshen) writeFileSync(target, deflateSync(raw, { level: 0 }), { flag: "wx" })
  if (freshen) {
    const actual = await run(git(root), ["hash-object", "-w", "--no-filters", "--stdin"], work)
    expect(actual.toString().trim()).toBe(hash(format, raw))
    const oldTime = Math.floor(Date.now() / 1000) - 21 * 86400
    utimesSync(target, oldTime, oldTime)
    expect(lstatSync(target).mode & 0o777).toBe(0o444)
  }
  mkdirSync(dirname(object(root, previous)), { recursive: true })
  writeFileSync(object(root, previous), deflateSync(old), { flag: "wx" })
  writeFileSync(path, work)
  writeFileSync(join(root, "keep"), old.subarray(7))
  const entries = `100644 ${previous}\tedit\0` + `100755 ${previous}\tkeep\0`
  await run(git(root), ["update-index", "-z", "--index-info"], entries)
  const source = snapshot(path)
  const keep = snapshot(join(root, "keep"))
  const config = snapshot(join(admin, "config"))
  const head = snapshot(join(admin, "HEAD"))
  const before = snapshot(index)
  const next = candidate({
    format,
    original: before.bytes,
    path: "edit",
    desired: { mode: "100644", bytes: source.bytes },
  })
  const oid = next.oid
  if (!oid || oid !== hash(format, raw)) throw new Error("객체 불일치")
  const objectRow = {
    id: randomUUID(),
    o1Token: randomUUID(),
    format,
    oid,
    admin: directory(admin),
    objects: directory(dirname(fan)),
    fan: directory(fan),
  }
  const approved = {
    id: randomUUID(),
    action: "stage",
    rootIdentity: directory(root),
    adminIdentity: objectRow.admin,
    scopeSha256: hash("sha256", JSON.stringify([source.identity, source.sha256, objectRow])),
    originalIdentity: before.identity,
    originalSha256: before.sha256,
    candidateSha256: hash("sha256", next.bytes),
    mtime: before.mtime,
  }
  const current = { ...approved, kind: "ordinary", status: "approved" }
  const proposal = indexIntent(approved, current)
  if (!proposal) throw new Error("승인 불일치")
  const checkScope = () =>
    directory(root) === approved.rootIdentity &&
    directory(admin) === objectRow.admin &&
    directory(dirname(fan)) === objectRow.objects &&
    directory(fan) === objectRow.fan &&
    isDeepStrictEqual(snapshot(path), source) &&
    isDeepStrictEqual(snapshot(join(root, "keep")), keep) &&
    isDeepStrictEqual(snapshot(join(admin, "config")), config) &&
    isDeepStrictEqual(snapshot(join(admin, "HEAD")), head) &&
    readdirSync(join(admin, "refs")).length === 0
  const db = join(base, `${objectRow.id}.db`)
  const temp = join(fan, `.omp-${objectRow.o1Token}.tmp`)
  return {
    root,
    db,
    objectRow,
    source,
    before,
    index,
    next,
    current,
    proposal,
    target,
    temp,
    checkScope,
    verifyCopy: () =>
      verifyCopy(root, format, previous, before.bytes, next.bytes, oid, source.bytes),
    ...commands(root, objectRow, proposal, source, work.length, next.bytes.length),
  }
}

type IndexCommand = {
  id: string
  rootIdentity: string
  originalIdentity: string
  originalSha256: string
  mtime: string
  candidateSha256: string
}

function commands(
  root: string,
  row: { o1Token: string; admin: string; objects: string; fan: string; oid: string },
  proposal: IndexCommand,
  work: { identity: string; sha256: string },
  length: number,
  size: number,
) {
  const chain: string[] = []
  for (let p = root; dirname(p) !== p; p = dirname(p)) chain.unshift(directory(p))
  const location = [Buffer.from(root).toString("base64"), chain.join(","), row.admin]
  const o1 = ["O1", row.o1Token, ...location, row.objects, row.fan, row.oid, length]
  const i1 = [
    "I1",
    proposal.id,
    ...location,
    Buffer.from("edit").toString("base64"),
    proposal.rootIdentity,
    work.identity,
    work.sha256,
    proposal.originalIdentity,
    proposal.originalSha256,
    proposal.mtime,
    proposal.candidateSha256,
    size,
  ]
  return { o1: o1.join(" "), i1: i1.join(" ") }
}

async function verifyCopy(
  root: string,
  format: Format,
  previous: string,
  original: Buffer,
  expected: Buffer,
  oid: string,
  desired: Buffer,
  preview = false,
) {
  const admin = join(root, ".git")
  const copy = mkdtempSync(join(base, "copy-"))
  const metadata = join(copy, ".git")
  mkdirSync(join(metadata, "refs"), { recursive: true })
  for (const name of ["HEAD", "config"]) copyFileSync(join(admin, name), join(metadata, name))
  const index = join(admin, "index")
  const destIndex = join(metadata, "index")
  if (preview) writeFileSync(destIndex, expected, { flag: "wx" })
  else copyFileSync(index, destIndex)
  for (const id of new Set([previous, oid])) {
    const dest = object(copy, id)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(object(root, id), dest)
    expect(snapshot(dest).identity).not.toBe(snapshot(object(root, id)).identity)
  }
  const copied = snapshot(destIndex)
  expect(copied.identity).not.toBe(snapshot(index).identity)
  expect(copied.bytes).toEqual(expected)
  const kept = decodeRawIndex(original, format)
  expect(decodeRawIndex(copied.bytes, format).raw[1]).toEqual(kept.raw[1])
  const entries = await run(git(copy), ["ls-files", "-s", "-z"])
  expect(entries.toString()).toBe(`100644 ${oid} 0\tedit\0` + `100755 ${previous} 0\tkeep\0`)
  if (kept.entries[1]?.assume)
    expect((await run(git(copy), ["ls-files", "-v", "-z"])).toString()).toBe("H edit\0h keep\0")
  expect(await run(git(copy), ["cat-file", "blob", oid])).toEqual(desired)
}

async function workspacePlan(
  change: "modify" | "delete" | "added" | "linked" | "unstage" | "old",
  format: Format = "sha1",
) {
  const { root: main, admin, index } = repository(format)
  const name = "dir/file.txt"
  const unstage = change === "unstage" || change === "old"
  const expected = Buffer.from("next\nmiddle\nlast")
  let root = main
  const original = "base\nmiddle\nlast"
  const previous = (await run(git(root), ["hash-object", "-w", "--stdin"], original))
    .toString()
    .trim()
  if (unstage || change === "linked") {
    const blob = (await run(git(main), ["hash-object", "-w", "--stdin"], expected))
      .toString()
      .trim()
    await run(git(main), ["update-index", "--add", "--cacheinfo", `100644,${blob},${name}`])
    const tree = (await run(git(main), ["write-tree"])).toString().trim()
    const commit = await run(
      git(main),
      ["hash-object", "-w", "-t", "commit", "--stdin"],
      `tree ${tree}\nauthor Test <test@example.invalid> 1 +0000\ncommitter Test <test@example.invalid> 1 +0000\n\nfixture\n`,
    )
    mkdirSync(join(admin, "refs", "heads"))
    writeFileSync(join(admin, "refs", "heads", "main"), commit)
    if (change === "linked") {
      root = mkdtempSync(join(base, "root-"))
      await run(git(main), ["worktree", "add", "-q", "--detach", root])
    }
  }
  const path = join(root, name)
  await run(
    git(root),
    ["update-index", "-z", "--index-info"],
    `100755 ${previous}\ta\0` + `100644 ${previous}\t${name}\0`,
  )
  await run(git(root), ["update-index", "--assume-unchanged", "a"])
  writeFileSync(join(root, "a"), original)
  mkdirSync(dirname(path), { recursive: true })
  if (change !== "delete") writeFileSync(path, "next\nmiddle\nother")
  const oid = createHash(format).update(`blob ${expected.length}\0`).update(expected).digest("hex")
  const target = object(main, oid)
  mkdirSync(dirname(target), { recursive: true })
  if (change === "old") {
    const expired = Date.now() / 1000 - 3 * 86400
    utimesSync(target, expired, expired)
  }
  const workspace = inspectRoot(root)
  const userData = mkdtempSync(join(base, "workspace-"))
  const objects = new Objects(userData, objectHelper)
  const project = { revision: 1 }
  const locate = () =>
    gitSource(
      {
        root: workspace,
        repository: inspectRoot(main),
        objects,
        assertAccess: () => expect(inspectRoot(root)).toEqual(workspace),
      },
      () => project.revision,
    )
  const link = {
    projectId: randomUUID(),
    workspaceId: randomUUID(),
    ...(!unstage && { sessionId: randomUUID(), generation: randomUUID() }),
  }
  const source = locate()
  async function replan(current = locate()) {
    const review = new Review()
    const { files, revision } = await review.list(current, link)
    const selected = files.find((item) => item.path === name)
    if (!selected) throw new Error("비교 항목 없음")
    const side = change === "added" || unstage ? ("staged" as const) : ("unstaged" as const)
    const request = { link, revision, side, id: selected.id }
    const { comparisonId, blocks } = await review.diff(current, request)
    return review.plan(current, {
      ...request,
      comparisonId,
      selection:
        change === "modify" || change === "linked" ? blocks.slice(0, 1).map(({ id }) => id) : "all",
      action: side === "staged" ? "unstage" : "stage",
    })
  }
  const environment = { objects, indexProbe, git: directGit }
  return {
    plan: await replan(source),
    replan,
    locate,
    userData,
    root,
    admin,
    index,
    path,
    expected,
    target,
    link,
    environment,
    source,
    project,
  }
}

test("H-1 세션에서 선택해도 보관 기록에는 작업 위치만 남긴다", { timeout: 15_000 }, async () => {
  const { plan, admin, expected, link } = await workspacePlan("modify")
  expect(plan.location).toMatchObject({
    admin,
    common: admin,
    database: directory(join(admin, "objects")),
  })
  const row = stagingRecord(
    plan,
    directory(join(admin, "objects")),
    snapshot(join(admin, "config")),
    hash("sha256", expected),
  )
  expect(row.review).toStrictEqual({
    projectId: link.projectId,
    workspaceId: link.workspaceId,
    path: "dir/file.txt",
    proof: plan.proof,
  })
})

test.each(["delete", "added"] as const)(
  "H-2 %s 삭제 Stage와 추가 전체 Unstage는 원문과 기록을 남기지 않는다",
  { timeout: 15_000 },
  async (change) => {
    const { plan, admin, userData, root, environment } = await workspacePlan(change)
    const before = evidence(root, userData)
    expect(() =>
      stagingRecord(
        plan,
        directory(join(admin, "objects")),
        snapshot(join(admin, "config")),
        hash("sha256", ""),
      ),
    ).toThrow(new DesktopError("unsupported"))
    await expect(prepareStaging(plan, environment)).rejects.toThrow(new DesktopError("unsupported"))
    expect(evidence(root, userData)).toStrictEqual(before)
  },
)

// 합성 보관본의 읽기 대조만 한다. 원래 loose 객체의 정체나 보존 기간은 입증하지 않는다.
async function observePack(
  root: string,
  row: ReturnType<typeof stagingRecord>,
  desired: Buffer,
  afterCopy?: () => void,
) {
  const limit = 1024 * 1024
  const unknown = { status: "unverified" as const }
  const { oid, format, backup } = row
  const { OMP_TEST_GIT: exe, RUNNER_TEMP: temp } = process.env
  if (
    !temp ||
    exe !== join(temp, "MinGit-2.55.0.3", "mingw64", "bin", "git.exe") ||
    exe !== directGit ||
    dirname(root) !== base ||
    !/^root-[a-zA-Z0-9]{6}$/.test(basename(root))
  )
    throw Error("격리 시험 전용")
  const workspace = inspectRoot(root)
  const pack = join(root, ".git", "objects", "pack")
  function select() {
    const current = location(workspace, workspace, { left: 64 })
    if (
      current.adminIdentity !== row.admin ||
      current.database !== row.objects ||
      !current.noRefs ||
      lstatSync(join(current.common, "packed-refs"), { throwIfNoEntry: false }) ||
      lstatSync(object(root, oid), { throwIfNoEntry: false })
    )
      throw new DesktopError("unsupported")
    const folder = directory(pack)
    const names = readdirSync(pack).sort()
    const stem = names[0]?.match(/^pack-([0-9a-f]+)\.idx$/)?.[1]
    if (
      !stem ||
      stem.length !== oid.length ||
      names[1] !== `pack-${stem}.pack` ||
      names.length > 3 ||
      (names.length === 3 && names[2] !== `pack-${stem}.rev`)
    )
      throw new DesktopError("unsupported")
    const files = names.slice(0, 2).map((name) => {
      const path = join(pack, name)
      const stat = file(path)
      if (stat.size > limit + 65536) throw new DesktopError("unsupported")
      const bytes = read(path, stat)
      return { name, bytes, stamp: stamp(stat), digest: hash("sha256", bytes) }
    })
    return { current, folder, files }
  }
  try {
    const before = select()
    const copy = repository(format)
    const folder = join(copy.admin, "objects", "pack")
    mkdirSync(folder)
    for (const { name, bytes } of before.files)
      writeFileSync(join(folder, name), bytes, { flag: "wx" })
    afterCopy?.()
    const command = git(copy.root)
    command.options.maxBuffer = limit
    const size = await run(command, ["cat-file", "-s", oid])
    if (backup.length > limit || size.toString() !== `${backup.length}\n`) return unknown
    const bytes = await run(command, ["cat-file", "blob", oid])
    if (
      bytes.length !== backup.length ||
      !bytes.equals(desired) ||
      hash("sha256", bytes) !== backup.sha256 ||
      createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== oid ||
      !isDeepStrictEqual(before, select())
    )
      return unknown
    return { ...unknown, observed: true }
  } catch (error) {
    if (error instanceof DesktopError || (error as NodeJS.ErrnoException).code === "ENOENT")
      return unknown
    throw error
  }
}

test.skipIf(!process.env.OMP_TEST_GIT)(
  "I0 묶음으로 옮긴 원문은 사본에서만 대조하고 게시를 확정하지 않는다",
  { timeout: 30000 },
  async () => {
    const { plan, root, admin, userData, expected, environment, target } =
      await workspacePlan("modify")
    const row = stagingRecord(
      plan,
      directory(join(admin, "objects")),
      snapshot(join(admin, "config")),
      hash("sha256", expected),
    )
    const { publish } = await prepareStaging(plan, environment)
    await publish()
    await run(git(root), ["repack", "-adqn"])
    expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
    const before = evidence(root, userData)
    await expect(observePack(root, row, expected)).resolves.toEqual({
      status: "unverified",
      observed: true,
    })
    expect(evidence(root, userData)).toStrictEqual(before)
    const check = async () => {
      const prior = evidence(root, userData)
      await expect(observePack(root, row, expected)).resolves.toEqual({ status: "unverified" })
      expect(evidence(root, userData)).toStrictEqual(prior)
    }
    const folder = join(admin, "objects", "pack")
    const name = readdirSync(folder).find((entry) => entry.endsWith(".pack"))
    if (!name) throw Error("missing pack")
    const packed = join(folder, name)
    const raw = readFileSync(packed)
    for (const alternate of [
      target,
      join(folder, `pack-${"a".repeat(40)}.pack`),
      join(admin, "refs", "replace", row.oid),
      join(admin, "objects", "info", "alternates"),
      join(admin, "objects", "info", "http-alternates"),
    ]) {
      mkdirSync(dirname(alternate), { recursive: true })
      writeFileSync(alternate, "fixture", { flag: "wx" })
      await check()
      rmSync(alternate)
    }
    const saved = join(base, "fixture.pack")
    renameSync(packed, saved)
    for (const altered of [Buffer.alloc(1024 * 1024 + 65537), raw.subarray(0, raw.length >> 1)]) {
      writeFileSync(packed, altered, { flag: "wx" })
      await check()
      rmSync(packed)
    }
    renameSync(saved, packed)
    for (const replace of [false, true]) {
      let expectedDisk: ReturnType<typeof evidence> | undefined
      const result = await observePack(root, row, expected, () => {
        renameSync(packed, join(userData, "holding"))
        if (replace) writeFileSync(packed, raw, { flag: "wx" })
        expectedDisk = evidence(root, userData)
      })
      expect(result).toEqual({ status: "unverified" })
      expect(evidence(root, userData)).toStrictEqual(expectedDisk)
      if (replace) rmSync(packed)
      renameSync(join(userData, "holding"), packed)
    }
    const final = evidence(root, userData)
    await expect(
      observePack(root, { ...row, backup: { ...row.backup, sha256: "a".repeat(64) } }, expected),
    ).resolves.toEqual({ status: "unverified" })
    await expect(
      observePack(root, { ...row, backup: { ...row.backup, length: 1024 * 1024 + 1 } }, expected),
    ).resolves.toEqual({ status: "unverified" })
    expect(evidence(root, userData)).toStrictEqual(final)
  },
)
test("H-3 같은 작업 위치에서 중첩 경로를 게시하고 재개봉해 독립적으로 대조한다", {
  timeout: 45_000,
}, async () => {
  const { plan, userData, root, index, path, expected, target, link, environment } =
    await workspacePlan("modify")
  openDatabase(userData).close()
  const original = snapshot(index)
  const disk = snapshot(path)
  const { id, publish } = await prepareStaging(plan, environment)
  async function resume() {
    const objects = new Objects(userData, objectHelper)
    const workspace = inspectRoot(root)
    return reopenStaging({ objects, git: directGit }, id, (projectId, workspaceId) => {
      if (projectId !== link.projectId || workspaceId !== link.workspaceId) return
      return gitSource(
        {
          objects,
          root: workspace,
          repository: workspace,
          assertAccess: () => expect(inspectRoot(root)).toEqual(workspace),
        },
        () => 2,
      )
    })
  }
  expect(snapshot(index)).toStrictEqual(original)
  expect(await resume()).toEqual({ status: "not-applied" })
  expect(await environment.objects.get(plan.originalSha256)).toEqual(original.bytes)
  expect(await environment.objects.get(plan.candidateSha256)).toEqual(plan.candidate)
  expect(await environment.objects.get(hash("sha256", expected))).toEqual(expected)
  await publish()
  expect(snapshot(index).bytes).toEqual(plan.candidate)
  expect(snapshot(path)).toStrictEqual(disk)
  expect(await run(git(root), ["show", ":dir/file.txt"])).toEqual(expected)
  expect(await run(git(root), ["ls-files", "-v", "-z"])).toEqual(
    Buffer.from("h a\0H dir/file.txt\0"),
  )
  const stable = evidence(root, userData)
  await expect(publish()).rejects.toThrow("stale")
  expect(await resume()).toEqual({ status: "applied" })
  expect(await reopenStaging(environment, id, () => undefined)).toEqual({ status: "unverified" })
  expect(evidence(root, userData)).toStrictEqual(stable)
  renameSync(target, `${target}.held`)
  const absent = evidence(root, userData)
  expect(await resume()).toEqual({
    status: "unverified",
    proposal: { oid: plan.oid, sha256: hash("sha256", expected) },
  })
  expect(evidence(root, userData)).toStrictEqual(absent)
  renameSync(`${target}.held`, target)
  await run(git(root), ["repack", "-adqn"])
  expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
  expect(await run(git(root), ["show", ":dir/file.txt"])).toEqual(expected)
  const packed = evidence(root, userData)
  expect(await resume()).toEqual({ status: "unverified" })
  expect(evidence(root, userData)).toStrictEqual(packed)
  using reopened = openDatabase(userData)
  expect(validate(reopened)).toBeGreaterThan(0)
})

test.each(["linked", "old"] as const)(
  "H 거절 %s 연결 Worktree와 만료된 기존 원문은 기록 전 거절한다",
  { timeout: 15_000 },
  async (change) => {
    const { plan, environment, root, userData, source } = await workspacePlan(change)
    expect(plan.object?.fanIdentity).toBeTruthy()
    expect(plan.location.admin !== plan.location.common).toBe(change === "linked")
    const before = evidence(root, userData, source.repository.displayPath)
    await expect(prepareStaging(plan, environment)).rejects.toThrow(new DesktopError("unsupported"))
    expect(evidence(root, userData, source.repository.displayPath)).toStrictEqual(before)
  },
)

testMutation("AT09 격리 원장: 미결 준비는 새 비교도 막는다", 45_000, async () => {
  const { plan, replan, locate, environment, root, userData } = await workspacePlan("unstage")
  const { id } = await prepareStaging(plan, environment)
  const next = await replan()
  expect(next.scopeSha256).not.toBe(plan.scopeSha256)
  const before = evidence(root, userData)
  await expect(prepareStaging(next, environment)).rejects.toThrow("busy")
  expect(await reopenStaging(environment, id, locate)).toEqual({ status: "not-applied" })
  await expect(acknowledgeStaging(environment, id, locate, "not-applied")).rejects.toThrow(
    "conflict",
  )
  expect(evidence(root, userData)).toStrictEqual(before)
})

testMutation("AT09 격리 원장: 동시 준비 중 원문 수신 전 중단도 보류한다", 45_000, async () => {
  const { plan, replan, locate, environment, root, userData } = await workspacePlan("unstage")
  const competing = await replan()
  const racing = {
    ...plan,
    async refresh() {
      const current = await plan.refresh()
      // 첫 준비의 재확인과 기록 사이에 두 번째 준비가 먼저 기록되고 O1 기동은 거절된다.
      await expect(
        prepareStaging(competing, {
          ...environment,
          indexProbe: { ...indexProbe, sha256: "0".repeat(64) },
        }),
      ).rejects.toThrow("denied")
      return current
    },
  }
  await expect(prepareStaging(racing, environment)).rejects.toThrow("busy")
  using db = new DatabaseSync(join(userData, "git-staging.sqlite"), { readOnly: true })
  const rows = db.prepare("SELECT id,scope,status,binding FROM staging").all()
  expect(rows).toEqual([
    { id: expect.any(String), scope: competing.scopeSha256, status: "prepared", binding: null },
  ])
  const id = String(rows[0]?.id)
  const before = evidence(root, userData)
  expect(await reopenStaging(environment, id, locate)).toEqual({ status: "unverified" })
  await expect(acknowledgeStaging(environment, id, locate, "not-applied")).rejects.toThrow(
    "conflict",
  )
  await expect(prepareStaging(plan, environment)).rejects.toThrow("busy")
  expect(evidence(root, userData)).toStrictEqual(before)
})

testMutation(
  "AT09 격리 원장: 준비 후 외부 Git 변경은 게시 전에 막고 양쪽을 보존한다",
  45_000,
  async () => {
    const { plan, replan, locate, environment, root, userData, index } =
      await workspacePlan("unstage")
    const observed: ReturnType<typeof evidence>[] = []
    const checked = {
      ...plan,
      async recheck() {
        observed.push(evidence(root, userData))
        try {
          await plan.recheck()
        } finally {
          observed.push(evidence(root, userData))
        }
      },
    }
    const { id, publish } = await prepareStaging(checked, environment)
    const external = Buffer.from("user edit\nmiddle\nlast")
    const oid = (await run(git(root), ["hash-object", "-w", "--stdin"], external)).toString().trim()
    await run(git(root), ["update-index", "--cacheinfo", `100644,${oid},dir/file.txt`])
    expect(await run(git(root), ["show", ":dir/file.txt"])).toEqual(external)
    function record() {
      using db = new DatabaseSync(join(userData, "git-staging.sqlite"), { readOnly: true })
      return db.prepare("SELECT * FROM staging WHERE id=?").get(id)
    }
    const current = snapshot(index)
    const row = record()
    expect(row?.status).toBe("prepared")
    // 새 비교 자체가 임시 폴더를 사용하므로 게시와 재개봉의 전체 흔적은 비교 후에 고정한다.
    const next = await replan()
    expect(record()).toStrictEqual(row)
    expect(snapshot(index)).toStrictEqual(current)
    const before = evidence(root, userData)
    await expect(publish()).rejects.toThrow("stale")
    expect(snapshot(index)).toStrictEqual(current)
    expect(await reopenStaging(environment, id, locate)).toEqual({ status: "unverified" })
    await expect(acknowledgeStaging(environment, id, locate, "not-applied")).rejects.toThrow(
      "conflict",
    )
    await expect(prepareStaging(next, environment)).rejects.toThrow("busy")
    expect(snapshot(index)).toStrictEqual(current)
    expect(record()).toStrictEqual(row)
    expect(observed).toHaveLength(2)
    expect(observed[0]).toStrictEqual(before)
    const after = evidence(root, userData)
    expect(observed[1]).toStrictEqual(after)
    // recheck의 capture-* 생성·제거 동안에만 임시 홈 자체의 수정 시각이 달라질 수 있다.
    const home = before[1]?.[0]
    if (!home || home[0] !== "") throw new Error("시험 홈 누락")
    home[5] = expect.any(BigInt)
    expect(after).toStrictEqual(before)
  },
)

testMutation("AT09 격리 원장: 완료 뒤 Git 변경은 새 준비를 막지 않는다", 45_000, async () => {
  const { plan, replan, locate, environment, index, root } = await workspacePlan("unstage")
  const original = snapshot(index)
  const { id, publish } = await prepareStaging(plan, environment)
  await publish()
  expect(snapshot(index).bytes).toEqual(plan.candidate)
  const previous = decodeRawIndex(original.bytes, "sha1").entries[1]?.oid
  await run(git(root), ["update-index", "--cacheinfo", `100644,${previous},dir/file.txt`])
  expect(await reopenStaging(environment, id, locate)).toEqual({ status: "unverified" })
  const fresh = await prepareStaging(await replan(), environment)
  expect(fresh.id).not.toBe(id)
  await fresh.publish()
  expect(await reopenStaging(environment, fresh.id, locate)).toEqual({ status: "applied" })
})

for (const fault of [
  "created",
  "ready",
  "receiving",
  "renamed",
  "post-rename-error",
  "revision",
  "ledger",
] as const) {
  testMutation(`AT09 격리 원장: ${fault} 중단 뒤 게시 근거를 유지한다`, 45_000, async (signal) => {
    const time = failurePhases("prepare", signal)
    onTestFailed(time.report)
    const { plan, environment, locate, replan, index, path, root, userData, project } =
      await workspacePlan("unstage")
    const original = snapshot(index)
    const disk = snapshot(path)
    const lock = `${index}.lock`
    const db = join(userData, "git-staging.sqlite")
    const probe =
      fault === "ready" || fault === "revision" || fault === "ledger"
        ? indexProbe
        : { ...indexProbe, fault }
    time.next("checkpoint")
    let bound: Buffer | undefined
    const operation = await prepareStaging(
      {
        ...plan,
        check() {
          if (fault === "ready" && lstatSync(lock, { throwIfNoEntry: false })) project.revision++
          if (fault === "revision" || fault === "ledger") {
            const stat = lstatSync(index, { bigint: true })
            if (`${stat.dev}:${stat.ino}` !== original.identity) {
              if (fault === "revision") project.revision++
              else {
                bound = readFileSync(db)
                writer.exec("BEGIN IMMEDIATE")
              }
            }
          }
          plan.check()
        },
      },
      { ...environment, indexProbe: probe },
    )
    using writer = new DatabaseSync(db)
    const { id } = operation
    time.next("publish")
    const publishing = expect(operation.publish()).rejects.toMatchObject({ code: "uncertain" })
    await expect(acknowledgeStaging(environment, id, locate, "not-applied")).rejects.toThrow("busy")
    await publishing
    time.next("lookup")
    if (fault === "ledger") {
      writer.exec("ROLLBACK")
      expect(readFileSync(db)).toEqual(bound)
    }
    const row = writer.prepare("SELECT status FROM staging WHERE id=?").get(operation.id)
    expect(row?.status).toBe(fault === "ledger" ? "bound" : "unverified")
    const applied = !["created", "ready", "receiving"].includes(fault)
    if (applied) expect(snapshot(index).bytes).toEqual(plan.candidate)
    else expect(snapshot(index)).toStrictEqual(original)
    expect(snapshot(path)).toStrictEqual(disk)
    const resume = () => reopenStaging(environment, id, locate)
    const acknowledge = (expected: "applied" | "not-applied") =>
      acknowledgeStaging(environment, id, locate, expected)
    if (!applied && lstatSync(lock, { throwIfNoEntry: false })) {
      const held = evidence(root, userData)
      expect(await resume()).toEqual({ status: "unverified" })
      await expect(acknowledge("not-applied")).rejects.toThrow("conflict")
      expect(evidence(root, userData)).toStrictEqual(held)
      // 이 시험이 만든 중단 잠금만 별도 보관한다. 재개봉은 잠금을 정리하지 않는다.
      renameSync(lock, join(userData, "interrupted.lock"))
    }
    const before = evidence(root, userData)
    const expected = applied ? "applied" : "not-applied"
    expect(await resume()).toEqual({ status: expected })
    expect(evidence(root, userData)).toStrictEqual(before)
    if (fault === "receiving" || fault === "ledger") {
      time.next("acknowledge")
      const next = applied ? undefined : await replan()
      if (next) await expect(prepareStaging(next, environment)).rejects.toThrow("busy")
      const prior = evidence(root, userData)
      await expect(acknowledge(applied ? "not-applied" : "applied")).rejects.toThrow("conflict")
      expect(evidence(root, userData)).toStrictEqual(prior)
      await acknowledge(expected)
      const after = evidence(root, userData)
      expect(await resume()).toEqual({ status: expected })
      await expect(operation.publish()).rejects.toThrow("stale")
      await expect(acknowledge(expected)).rejects.toThrow("conflict")
      expect(evidence(root, userData)).toStrictEqual(after)
      if (next) expect((await prepareStaging(next, environment)).id).not.toBe(id)
    }
    time.finish()
  })
}

testMutation("AT09 격리 원장: 남은 저널과 구버전을 그대로 보존한다", 45_000, async () => {
  const { plan, environment, locate, replan, root, userData } = await workspacePlan("unstage")
  const { id } = await prepareStaging(plan, environment)
  const next = await replan()
  const db = join(userData, "git-staging.sqlite")
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    writeFileSync(db + suffix, "interrupted", { flag: "wx" })
    const before = evidence(root, userData)
    await expect(prepareStaging(next, environment)).rejects.toMatchObject({ code: "journal" })
    expect(await reopenStaging(environment, id, locate)).toEqual({
      status: "unverified",
      reason: "journal",
    })
    expect(evidence(root, userData)).toStrictEqual(before)
    renameSync(db + suffix, join(userData, `retained${suffix}`))
  }
  const old = new DatabaseSync(db)
  old.exec("PRAGMA user_version=1")
  old.close()
  const before = evidence(root, userData)
  await expect(prepareStaging(next, environment)).rejects.toThrow("unsupported")
  expect(await reopenStaging(environment, id, locate)).toEqual({ status: "unverified" })
  expect(evidence(root, userData)).toStrictEqual(before)
})

test("H 기존 원문으로 전체 Unstage하고 변경된 DB 버전·스키마·승인은 거절한다", {
  timeout: 45_000,
}, async () => {
  const { plan, environment, root, userData, source, expected, target } = await workspacePlan(
    "unstage",
    "sha256",
  )
  const loose = snapshot(target)
  const { id, publish } = await prepareStaging(plan, environment)
  await publish()
  expect(snapshot(target)).toStrictEqual(loose)
  expect(await run(git(root), ["show", ":dir/file.txt"])).toEqual(expected)
  const resume = () => reopenStaging(environment, id, () => source)
  expect(await resume()).toEqual({ status: "applied" })
  const db = join(userData, "git-staging.sqlite")
  for (const sql of [
    "PRAGMA user_version=1",
    "PRAGMA user_version=2; CREATE TABLE extra(n)",
    "DROP TABLE extra; UPDATE staging SET binding='changed'",
  ]) {
    const writer = new DatabaseSync(db)
    writer.exec(sql)
    writer.close()
    const before = evidence(root, userData)
    expect(await resume()).toEqual({ status: "unverified" })
    expect(evidence(root, userData)).toStrictEqual(before)
  }
})

test.each(["revision", "schema"] as const)(
  "H %s 게시 직전 작업 세대나 기록 형식이 바뀌면 인덱스를 그대로 둔다",
  { timeout: 30_000 },
  async (change) => {
    const { plan, environment, root, userData, project } = await workspacePlan("modify")
    const { publish } = await prepareStaging(plan, environment)
    if (change === "revision") project.revision++
    else {
      using writer = new DatabaseSync(join(userData, "git-staging.sqlite"))
      writer.exec("CREATE TRIGGER unexpected AFTER UPDATE ON staging BEGIN SELECT 1; END")
    }
    const before = evidence(root, userData)
    await expect(publish()).rejects.toThrow(change === "revision" ? "stale" : "unsupported")
    expect(evidence(root, userData)).toStrictEqual(before)
  },
)

const headText = "H1\n중간\nH2\n"
const indexText = "I1\n중간\nI2"
const diskText = "W1\n중간\nW2\n"
const partial = "W1\n중간\nI2"

async function mixedComparison(
  format: Format,
  action: "stage" | "unstage",
  expected: Buffer,
  fault = "",
) {
  const { root, admin, index, path } = repository(format)
  const blob = async (text: string) =>
    (await run(git(root), ["hash-object", "-w", "--no-filters", "--stdin"], text)).toString().trim()
  const head = await blob(headText)
  const previous = await blob(indexText)
  await run(
    git(root),
    ["update-index", "-z", "--index-info"],
    `100644 ${head}\tedit\0` + `100755 ${previous}\tkeep\0`,
  )
  const tree = (await run(git(root), ["write-tree"])).toString().trim()
  const commit = await run(
    git(root),
    ["hash-object", "-w", "-t", "commit", "--stdin"],
    `tree ${tree}\nauthor Test <test@example.invalid> 1 +0000\ncommitter Test <test@example.invalid> 1 +0000\n\nfixture\n`,
  )
  mkdirSync(join(admin, "refs", "heads"))
  writeFileSync(join(admin, "refs", "heads", "main"), commit)
  await run(git(root), ["update-index", "--cacheinfo", `100644,${previous},edit`])
  await run(git(root), ["update-index", "--assume-unchanged", "keep"])
  writeFileSync(path, diskText)
  writeFileSync(join(root, "keep"), indexText)
  const oid = createHash(format).update(`blob ${expected.length}\0`).update(expected).digest("hex")
  const target = object(root, oid)
  if (fault !== "missing fan") mkdirSync(dirname(target), { recursive: true })
  if (fault === "future" || fault === "old") {
    const time = Date.now() / 1000 + (fault === "future" ? 1 : -3) * 86400
    utimesSync(target, time, time)
  }
  const workspace = inspectRoot(root)
  const source = {
    workspace,
    repository: workspace,
    revision: 1,
    folder: mkdtempSync(join(base, "private-")),
    check: () => expect(inspectRoot(root)).toEqual(workspace),
  }
  const review = new Review()
  const link = { projectId: randomUUID(), workspaceId: randomUUID() }
  const { files, revision } = await review.list(source, link)
  const edit = files.find((file) => file.path === "edit")
  if (!edit) throw new Error("비교 항목 없음")
  const side = action === "stage" ? ("unstaged" as const) : ("staged" as const)
  const selected = { id: edit.id, link, revision, side }
  return { root, admin, index, path, previous, target, oid, source, link, review, selected }
}

for (const format of ["sha1", "sha256"] as const) {
  testMutation(`R09-AC1 ${format} 부분 Unstage 미리보기와 게시를 구별한다`, 45_000, async () => {
    const expected = Buffer.from("H1\n중간\nI2")
    const { root, index, path, previous, oid, source, review, selected } = await mixedComparison(
      format,
      "unstage",
      expected,
    )
    async function firstBlock() {
      const { comparisonId, blocks } = await review.diff(source, selected)
      const first = blocks[0]
      if (!first || blocks.length !== 2) throw new Error("두 블록 필요")
      return { ...selected, comparisonId, action: "unstage" as const, selection: [first.id] }
    }

    const before = evidence(root)
    const original = snapshot(index)
    const disk = snapshot(path)
    expect(await run(git(root), ["show", ":edit"])).toEqual(Buffer.from(indexText))
    expect(disk.bytes).toEqual(Buffer.from(diskText))
    const request = await firstBlock()
    expect(await review.preview(source, request)).toEqual({
      path: "edit",
      action: "unstage",
      selection: request.selection,
      result: { mode: "100644", text: expected.toString() },
    })
    await expect(review.plan(source, request)).rejects.toThrow("stale")
    expect(evidence(root)).toStrictEqual(before)

    const plan = await review.plan(source, await firstBlock())
    const objects = new Objects(source.folder, objectHelper)
    const environment = { objects, indexProbe, git: directGit }
    const { id, publish } = await prepareStaging(plan, environment)
    expect(snapshot(index)).toStrictEqual(original)
    expect(snapshot(path)).toStrictEqual(disk)
    await publish()
    expect(await run(git(root), ["show", ":edit"])).toEqual(expected)
    await verifyCopy(root, format, previous, original.bytes, plan.candidate, oid, expected)
    expect(await reopenStaging(environment, id, () => source)).toEqual({ status: "applied" })
    expect(snapshot(path)).toStrictEqual(disk)
  })
}

async function reviewed(format: Format, action: "stage" | "unstage", fault: string) {
  const expected = Buffer.from(action === "stage" ? partial : headText)
  const { root, admin, index, path, previous, target, oid, source, link, review, selected } =
    await mixedComparison(format, action, expected, fault)
  const diff = await review.diff(source, selected)
  const first = diff.blocks[0]
  if (!first || diff.blocks.length !== 2) throw new Error("두 블록 필요")
  const selection = action === "stage" ? [first.id] : ("all" as const)
  const request = { ...selected, action, selection, comparisonId: diff.comparisonId }
  const before = snapshot(index)
  const disk = snapshot(path)
  const plan = await review.plan(source, request)
  await expect(review.plan(source, request)).rejects.toThrow("stale")
  expect(plan.desired?.bytes).toEqual(expected)
  expect(plan.work).toEqual({ identity: disk.identity, sha256: disk.sha256 })
  expect(plan.work?.sha256).not.toBe(hash("sha256", expected))
  expect(plan.oid).toBe(oid)
  expect(plan.format).toBe(format)
  expect(plan.path).toBe("edit")
  expect(plan.action).toBe(action)
  expect(decodeRawIndex(before.bytes, format).entries[1]?.assume).toBe(true)
  // diff는 원래 목록 ID로 다시 조회해 목록 proof와 출처를 대조한다. 새 블록 ID는 쓰지 않는다.
  async function recheck() {
    const fresh = await review.diff(source, selected)
    expect(fresh.before).toEqual(diff.before)
    expect(fresh.after).toEqual(diff.after)
    expect(fresh.blocks.map(({ before, after }) => ({ before, after }))).toEqual(
      diff.blocks.map(({ before, after }) => ({ before, after })),
    )
    expect(snapshot(index)).toStrictEqual(before)
    expect(snapshot(path)).toStrictEqual(disk)
    expect(directory(dirname(target))).toBe(plan.object?.fanIdentity)
  }
  return {
    root,
    admin,
    index,
    path,
    previous,
    expected,
    target,
    source,
    link,
    plan,
    before,
    disk,
    recheck,
  }
}

// 두 도우미의 실제 부모가 각 SQLite 커밋을 마친 뒤에만 다음 입력을 기다린다.
const owner = `
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { bindIndexLock } from ${JSON.stringify(new URL("./index-intent.ts", import.meta.url).href)}
import { stagingReceipt } from ${JSON.stringify(new URL("./staging-receipt.ts", import.meta.url).href)}
const lines = createInterface({input: process.stdin})[Symbol.asyncIterator]()
async function take() {
  const line = await lines.next()
  assert(!line.done)
  return line.value
}
console.log("BOOT")
assert.equal(await take(), "START")
const { db, objectRow, current, proposal, o1, i1, source, next, previous, fault, restore } = JSON.parse(await take())
const journal = new DatabaseSync(db)
journal.exec("PRAGMA synchronous=FULL")
if (restore) {
  assert.notEqual(restore, objectRow.o1Token)
  assert.equal(o1.split(" ")[1],restore)
  const armed = journal.prepare(\`INSERT INTO restores
    SELECT i.id,?,NULL FROM intentions i JOIN objects o ON o.id=i.objectId AND o.oid=i.oid
    WHERE i.id=? AND i.data=? AND o.id=? AND o.oid=? AND o.token=? AND o.data=?\`)
    .run(restore,proposal.id,JSON.stringify(proposal),objectRow.id,objectRow.oid,objectRow.o1Token,JSON.stringify(objectRow))
  assert.equal(armed.changes,1)
  await barrier("RESTORE")
  const response = await send(o1,Buffer.from(source,"base64"),fault)
  assert.equal(response.length,2)
  assert.match(response[0],/^(CREATED|REUSED) [0-9]+:[1-9][0-9]*$/)
  assert.equal(response[1],"DONE")
  const saved = journal.prepare("UPDATE restores SET receipt=? WHERE token=? AND receipt IS NULL")
    .run(response[0],restore)
  assert.equal(saved.changes,1)
  journal.close()
  process.exit(0)
}
journal.exec(\`CREATE TABLE objects(id TEXT PRIMARY KEY, oid TEXT, token TEXT UNIQUE, data TEXT, UNIQUE(id,oid)) STRICT;
  CREATE TABLE intentions(id TEXT PRIMARY KEY, objectId TEXT, oid TEXT, data TEXT, binding TEXT,
    FOREIGN KEY(objectId,oid) REFERENCES objects(id,oid)) STRICT;
  CREATE TABLE restores(id TEXT PRIMARY KEY REFERENCES intentions(id), token TEXT UNIQUE, receipt TEXT) STRICT\`)
const original = JSON.stringify(previous ? {...objectRow,previous,proposal} : objectRow)
journal.prepare("INSERT INTO objects VALUES(?,?,?,?)").run(objectRow.id,objectRow.oid,objectRow.o1Token,original)
async function barrier(message) {
  console.log(message)
  assert.equal(await take(), "GO")
}
async function send(command, body, injection) {
  const response = []
  const child = spawn(process.argv[1],[],{
    stdio:["pipe","pipe","inherit"],windowsHide:true,
    env:{...process.env,INDEX_PROBE_FAULT:injection}
  })
  const closed = once(child,"close")
  child.stdin.write(command+"\\n")
  for await (const line of createInterface({input:child.stdout})) {
    if (line === "READY") child.stdin.write(body)
    else if (line.startsWith("READY ")) {
      const bound = bindIndexLock(proposal,current,line.slice(6))
      assert(bound)
      const result = journal.prepare(\`UPDATE intentions SET data=?
        WHERE id=? AND data=? AND binding IS ? AND objectId=? AND oid=? AND EXISTS
          (SELECT 1 FROM objects WHERE id=objectId AND oid=intentions.oid AND token=? AND data=?)\`)
        .run(JSON.stringify(bound),bound.id,JSON.stringify(proposal),binding,objectRow.id,objectRow.oid,objectRow.o1Token,record)
      if (result.changes !== 1) {
        child.stdin.end()
        await closed
        console.log("UNVERIFIED")
        return
      }
      await barrier(line)
      child.stdin.write("DATA\\n")
      child.stdin.write(injection === "receiving" ? body.subarray(0,body.length >> 1) : body)
    } else if (line === "PREPARED" || line === "INDEXED") {
      await barrier(line)
      child.stdin.write("GO\\n")
    } else {
      response.push(line)
      console.log(line)
    }
  }
  const [code,signal] = await closed
  if (code === 91) await barrier("EXIT 91")
  if (code === 1 && injection === "after-index") {
    assert.deepEqual(response,["ERROR unverified"])
    console.log("UNVERIFIED")
  } else if (code === 1 && fault === "work-identity" && command.startsWith("I1O ")) {
    assert.deepEqual(response,["ERROR conflict"])
  } else assert.equal(code,0)
  assert.equal(signal,null)
  return response
}
await barrier("OBJECT")
const observed = await send(o1,Buffer.from(source,"base64"),fault.startsWith("O1-") ? fault.slice(3) : undefined)
await barrier("VERIFIED")
let command = i1
let record = original
let binding = null
if (objectRow.approved) {
  const receipt = JSON.parse(await take())
  const {objects,fan,oid,backup,config,target} = objectRow
  assert.deepEqual(observed,[(target.kind === "new" ? "CREATED " : "REUSED ")+receipt.identity,"DONE"])
  const sealed = stagingReceipt({...objectRow,receipt})
  assert(sealed)
  binding = sealed.binding
  record = JSON.stringify(sealed.row)
  const result = journal.prepare("UPDATE objects SET data=? WHERE id=? AND data=? AND oid=? AND token=?")
    .run(record,objectRow.id,original,oid,objectRow.o1Token)
  if (result.changes !== 1) {
    console.log("UNVERIFIED")
    journal.close()
    process.exit(0)
  }
  await barrier("RECORDED")
  command = ["I1O",i1.slice(3),objects,fan,oid,backup.length,receipt.identity,receipt.sha256,config.identity,config.sha256].join(" ")
}
if (previous) {
  const { identity,sha256,mtime,configId,configSha256 } = previous
  assert.deepEqual(observed,["REUSED "+identity,"DONE"])
  const head = [i1.slice(3),objectRow.objects,objectRow.fan,objectRow.oid,Buffer.from(source,"base64").length,identity,sha256,configId,configSha256,"REUSED"].join(" ")
  const reply = await send("O1F "+head+" "+mtime)
  assert.equal(reply.length,2)
  assert.equal(reply[1],"DONE")
  assert.match(reply[0],/^FRESHENED [1-9][0-9]{0,18}$/)
  const freshened = reply[0].split(" ")[1]
  assert(BigInt(freshened)>BigInt(mtime))
  await barrier("RECEIVED")
  record = JSON.stringify({...objectRow,previous,proposal,freshened})
  const result = journal.prepare("UPDATE objects SET data=? WHERE id=? AND data=?").run(record,objectRow.id,original)
  assert.equal(result.changes,1)
  await barrier("RECORDED")
  command = "I1F "+head+" "+freshened
}
const armed = journal.prepare("INSERT INTO intentions SELECT ?,id,oid,?,? FROM objects WHERE id=? AND oid=? AND token=? AND data=?")
  .run(proposal.id,JSON.stringify(proposal),binding,objectRow.id,objectRow.oid,objectRow.o1Token,record)
if (armed.changes === 1) {
  await barrier("INDEX")
  await send(command,Buffer.from(next,"base64"),fault.startsWith("I1-") ? fault.slice(3) : fault==="after-index"?fault:undefined)
} else console.log("UNVERIFIED")
journal.close()
process.exit(0)
`

function reopen(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const record = db.prepare("SELECT id,oid,token,data FROM objects").get()
    const linked = db.prepare("SELECT * FROM intentions").get()
    const restore = db.prepare("SELECT * FROM restores").get()
    const objectRow = JSON.parse(String(record?.data))
    const linkedReceipt =
      linked?.binding &&
      linked.id === objectRow?.approved?.id &&
      record?.id === objectRow.id &&
      record?.token === objectRow.o1Token &&
      record?.oid === objectRow.oid
    return {
      ...(restore && { restore: { ...restore } }),
      ...(linkedReceipt ? { binding: linked.binding } : {}),
      objectRow,
      saved: linked && JSON.parse(String(linked.data)),
      objectId: linked?.objectId,
      oid: linked?.oid,
    }
  } finally {
    db.close()
  }
}

function present(target: string, temp: string) {
  if (lstatSync(temp, { throwIfNoEntry: false })) return false
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 + 65536) return false
  const decoded = inflateSync(snapshot(target).bytes, {
    maxOutputLength: raw.length,
    rejectGarbageAfterEnd: true,
  })
  return decoded.equals(raw)
}

function recover(hasObject: boolean, index: string) {
  if (!hasObject) return "unverified"
  if (index === "candidate") return "applied"
  return index === "original" ? "not-applied" : "unverified"
}

async function launchOwner(timeout = 5000) {
  const { parent, closed, lines, finish, go } = await startWriter(
    base,
    owner,
    join(base, "probe", "mutation.exe"),
    timeout,
  )
  let last = "START"
  onTestFailed(() => console.error("[transaction]", last))
  const readLine = async () => {
    const line = await lines.next()
    if (line.done) throw new Error(`트랜잭션 응답 중단: ${last} 이후`)
    last =
      /^(?:OBJECT|REUSED|CREATED|DONE|VERIFIED|PREPARED|FRESHENED|RECEIVED|RECORDED|INDEX|READY|INDEXED|RESTORE)(?= |$)/.exec(
        line.value,
      )?.[0] ?? "응답"
    return line.value
  }
  return { parent, closed, readLine, go, finish }
}

function checkResidue(target: string, temp: string, created: boolean) {
  const stat = lstatSync(temp, { bigint: true })
  if (created) {
    expect(stat.nlink).toBe(1n)
    expect(stat.size).toBe(0n)
    expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
  } else {
    expect(stat.nlink).toBe(2n)
    expect(lstatSync(target, { bigint: true }).ino).toBe(stat.ino)
    expect(inflateSync(readFileSync(temp), { maxOutputLength: raw.length })).toEqual(raw)
  }
}

async function exercise(fault: string, format: Format = "sha1", reuse = false) {
  const sample = await fixture(format, reuse)
  const { db, objectRow, proposal, current, source, next, o1, i1, target, temp, before, index } =
    sample
  const { parent, closed, readLine, go, finish } = await launchOwner()
  const lock = `${index}.lock`
  const residue = fault.startsWith("O1-")
  const denied = fault === "missing" || fault === "changed"
  const intact = () => sample.checkScope() && present(target, temp)
  let started = false
  let bound: string | null = null
  const success = fault === "success"
  const applied = success || fault === "I1-renamed"
  const existing = reuse && snapshot(target)
  try {
    const request = {
      db,
      objectRow,
      current,
      proposal,
      o1,
      i1,
      fault,
      source: source.bytes.toString("base64"),
      next: next.bytes.toString("base64"),
    }
    parent.stdin.write(`${JSON.stringify(request)}\n`)
    expect(await readLine()).toBe("OBJECT")
    expect(reopen(db).objectRow).toStrictEqual(objectRow)
    go()
    if (!residue) {
      const response = await readLine()
      expect(response).toBe(`${reuse ? "REUSED" : "CREATED"} ${snapshot(target).identity}`)
      expect(await readLine()).toBe("DONE")
      expect(await readLine()).toBe("VERIFIED")
      expect(intact()).toBe(true)
      const published = snapshot(target)
      if (existing) expect(published).toStrictEqual(existing)
      go()
      expect(await readLine()).toBe("INDEX")
      expect(reopen(db)).toStrictEqual({
        objectRow,
        saved: proposal,
        objectId: objectRow.id,
        oid: objectRow.oid,
      })
      if (fault === "missing") renameSync(target, `${target}.held`)
      if (fault === "changed") writeFileSync(target, deflateSync(old))
      if (intact() && isDeepStrictEqual(snapshot(target), published) && fault !== "between") {
        go()
        started = true
      }
    }
    expect(started).toBe(success || fault.startsWith("I1-"))
    if (started && fault !== "I1-created") {
      const ready = await readLine()
      if (!ready?.startsWith("READY ")) throw new Error(`잠금 준비 실패: ${ready}`)
      bound = ready.slice(6)
      expect(reopen(db).saved).toStrictEqual({ ...proposal, lockIdentity: bound })
      go()
      if (fault !== "I1-receiving") {
        expect(await readLine()).toBe("PREPARED")
        if (fault !== "I1-prepared") go()
      }
    }
    if (success) {
      expect(await readLine()).toBe(`PUBLISHED ${bound}`)
      expect(await readLine()).toBe("DONE")
      expect(await closed).toEqual([0, null])
    } else {
      if (residue || (started && fault !== "I1-prepared")) expect(await readLine()).toBe("EXIT 91")
      expect(parent.kill()).toBe(true)
      expect(await closed).toEqual([null, "SIGTERM"])
    }
    const reopened = reopen(db)
    expect(reopened.objectRow).toStrictEqual(objectRow)
    expect(reopened.saved).toEqual(residue ? undefined : { ...proposal, lockIdentity: bound })
    expect(sample.checkScope()).toBe(true)
    const actual = snapshot(index)
    const remaining = lstatSync(lock, { throwIfNoEntry: false }) ? snapshot(lock) : null
    const { bytes, mtime, identity } = actual
    const status = confirmIndexIntent(reopened.saved, current, {
      bytes,
      mtime,
      identity,
      lockIdentity: remaining?.identity ?? null,
    })
    expect(recover(intact(), status.index)).toBe(
      residue || denied ? "unverified" : applied ? "applied" : "not-applied",
    )
    if (applied) {
      expect(identity).toBe(bound)
      expect(bytes).toEqual(next.bytes)
      expect(mtime).toBe(before.mtime)
      await sample.verifyCopy()
      expect(sample.checkScope()).toBe(true)
    } else expect(actual).toStrictEqual(before)
    if (!started || applied) expect(remaining).toBeNull()
    else {
      expect(status.lock).toBe("unverified")
      if (bound) expect(remaining?.identity).toBe(bound)
      const length =
        fault === "I1-created"
          ? 0
          : fault === "I1-receiving"
            ? next.bytes.length >> 1
            : next.bytes.length
      expect(remaining?.bytes).toEqual(next.bytes.subarray(0, length))
      if (fault === "I1-prepared") expect(remaining?.mtime).toBe(before.mtime)
    }
    if (residue) checkResidue(target, temp, fault === "O1-created")
    if (denied) {
      const missing = fault === "missing"
      const retained = missing ? `${target}.held` : target
      expect(inflateSync(readFileSync(retained), { maxOutputLength: raw.length })).toEqual(
        missing ? raw : old,
      )
    }
  } finally {
    await finish()
  }
}

test.each(["missing", "changed"])("I1 직전 객체 %s 상태이면 실행 전에 차단한다", async (fault) => {
  await exercise(fault)
})

test.each(["O1-created", "O1-linked"])("부모 종료: %s 잔류는 미상으로 보존한다", async (fault) => {
  await exercise(fault)
})

test("부모 종료: O1과 I1 사이에는 객체를 보존하고 원본이면 미적용이다", async () => {
  await exercise("between")
})

for (const fault of ["created", "receiving", "prepared", "renamed"]) {
  testMutation(
    `부모 종료: I1 ${fault} 뒤 재개봉하고 실제 잠금과 인덱스를 판정한다`,
    10_000,
    async () => {
      await exercise(`I1-${fault}`)
    },
  )
}

test.each([
  ["sha1", false],
  ["sha256", true],
] as const)("연결 검증: %s 재사용 %s 게시 사본을 Git과 대조한다", async (format, reuse) => {
  await exercise("success", format, reuse)
})

type Sample = Awaited<ReturnType<typeof fixture>>

async function guardedFixture(format: Format) {
  const sample = await fixture(format, true, true)
  const userData = mkdtempSync(join(base, "data-"))
  const objects = new Objects(userData, objectHelper)
  const bytes = sample.source.bytes
  expect(bytes.length).toBeLessThanOrEqual(1024 * 1024)
  expect(bytes).toEqual(work)
  const sha256 = await objects.put(bytes)
  expect(sha256).toBe(sample.source.sha256)
  const objectRow = { ...sample.objectRow, backup: { sha256, length: bytes.length } }
  return {
    ...sample,
    db: join(userData, "intent.db"),
    objectRow,
    userData,
    backup: join(objects.directory, sha256),
  }
}

type Guarded = Awaited<ReturnType<typeof guardedFixture>>

async function readBackup(
  userData: string,
  expectedOid: string | null,
  expectedFormat: Format,
  row: Pick<Guarded["objectRow"], "backup" | "format" | "oid">,
) {
  const { backup, format, oid } = row
  for (const name of ["checkpoint-objects", "checkpoint-staging"])
    if (!lstatSync(join(userData, name), { throwIfNoEntry: false })?.isDirectory()) return
  const objects = new Objects(userData, objectHelper)
  if (
    !/^[0-9a-f]{64}$/.test(backup.sha256) ||
    backup.length > 1024 * 1024 ||
    (lstatSync(join(objects.directory, backup.sha256), { throwIfNoEntry: false })?.size ?? 0) >
      1024 * 1024
  )
    return
  const bytes = await objects.get(backup.sha256)
  const actual = createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
  if (
    bytes.length === backup.length &&
    bytes.length <= 1024 * 1024 &&
    hash("sha256", bytes) === backup.sha256 &&
    actual === oid &&
    oid === expectedOid &&
    format === expectedFormat
  )
    return bytes
}

function changeRecord(db: string, record: { id: string }) {
  const writer = new DatabaseSync(db)
  try {
    expect(
      writer.prepare("UPDATE objects SET data=? WHERE id=?").run(JSON.stringify(record), record.id)
        .changes,
    ).toBe(1)
  } finally {
    writer.close()
  }
}

// 재시작 시에는 메모리의 계획·비교·승인 없이 격리한 기록과 실제 파일만 읽는다.
async function restart(
  userData: string,
  locate: (projectId: string, workspaceId: string) => string | undefined,
) {
  try {
    const rows = reopen(join(userData, "intent.db"))
    const sealed = stagingReceipt(rows.objectRow)
    if (!sealed || rows.binding !== sealed.binding) return "unverified"
    const { row } = sealed
    if (rows.objectId !== row.id || rows.oid !== row.oid) return "unverified"
    const { approved, receipt, format, oid, review } = row
    const root = locate(review.projectId, review.workspaceId)
    if (!root || directory(root) !== approved.rootIdentity) return "unverified"
    const admin = join(root, ".git")
    if (directory(admin) !== approved.adminIdentity || row.admin !== approved.adminIdentity)
      return "unverified"
    const target = object(root, oid)
    const index = join(admin, "index")
    const lock = `${index}.lock`
    const { bytes, mtime, identity } = snapshot(index)
    const observed = confirmIndexIntent(
      rows.saved,
      { ...approved, kind: "ordinary", status: "approved" },
      {
        bytes,
        mtime,
        identity,
        lockIdentity: lstatSync(lock, { throwIfNoEntry: false }) ? snapshot(lock).identity : null,
      },
    )
    if (
      observed.index === "unverified" ||
      directory(join(admin, "objects")) !== row.objects ||
      !lstatSync(target, { throwIfNoEntry: false }) ||
      directory(dirname(target)) !== row.fan ||
      lstatSync(join(dirname(target), `.omp-${row.o1Token}.tmp`), { throwIfNoEntry: false })
    )
      return "unverified"
    const actual = snapshot(target)
    if (
      actual.identity !== receipt.identity ||
      actual.sha256 !== receipt.sha256 ||
      actual.mtime !== receipt.mtime
    )
      return "unverified"
    const work = snapshot((await safeFile(inspectRoot(root), review.path)).path)
    const config = snapshot(join(admin, "config"))
    if (
      work.identity !== row.work.identity ||
      work.sha256 !== row.work.sha256 ||
      config.identity !== row.config.identity ||
      config.sha256 !== row.config.sha256
    )
      return "unverified"
    const desired = await readBackup(userData, oid, format, row)
    if (!desired) return "unverified"
    const objects = new Objects(userData, objectHelper)
    for (const address of [approved.originalSha256, approved.candidateSha256])
      if (file(join(objects.directory, address)).size > 1024n * 1024n) return "unverified"
    const original = await objects.get(approved.originalSha256)
    const next = await objects.get(approved.candidateSha256)
    const previous = decodeRawIndex(original, format).entries[0]?.oid
    const selected = decodeRawIndex(next, format).entries[0]
    if (!previous || selected?.oid !== oid || selected.relativePath !== review.path)
      return "unverified"
    const published = observed.index === "candidate"
    await verifyCopy(
      root,
      format,
      previous,
      original,
      published ? next : original,
      published ? oid : previous,
      published ? desired : Buffer.from(indexText),
    )
    return { status: recover(true, observed.index), lock: observed.lock }
  } catch (error) {
    if (error instanceof DesktopError || error instanceof SyntaxError) return "unverified"
    throw error
  }
}

async function rehearse(format: Format, action: "stage" | "unstage", fault: string) {
  const sample = await reviewed(format, action, fault)
  const { root, admin, index, path, previous, expected, target, plan, before, disk } = sample
  const { work, object: state, oid, desired, candidate } = plan
  const lock = `${index}.lock`
  if (!work || !oid || !state || !desired) throw new Error("게시 대상 없음")
  const userData = mkdtempSync(join(base, "data-"))
  const db = join(userData, "intent.db")
  const trusted = { ...sample.link, root }
  const resume = () =>
    restart(userData, (projectId, workspaceId) =>
      projectId === trusted.projectId && workspaceId === trusted.workspaceId
        ? trusted.root
        : undefined,
    )
  const fan = state.fanIdentity
  const admit = () => {
    if (!fan || directory(dirname(target)) !== fan) throw new DesktopError("unsupported")
    if (state.kind === "loose") {
      const stat = file(target)
      const age = Date.now() - Number(stat.mtimeMs)
      if (age < 0 || age >= 2 * 86400_000) throw new DesktopError("unsupported")
      if (stamp(stat) !== state.stamp || snapshot(target).sha256 !== state.sha256)
        throw new DesktopError("stale")
    } else if (lstatSync(target, { throwIfNoEntry: false })) throw new DesktopError("stale")
  }
  if (["missing fan", "old", "future"].includes(fault)) {
    const initial = evidence(root)
    expect(admit).toThrow("unsupported")
    expect(evidence(root)).toStrictEqual(initial)
    expect(readdirSync(userData)).toEqual([])
    return
  }
  admit()
  if (!fan) throw new Error("객체 폴더 없음")
  if ([desired.bytes, before.bytes, candidate].some((bytes) => bytes.length > 1024 * 1024))
    throw new DesktopError("unsupported")
  const objects = new Objects(userData, objectHelper)
  const sha256 = await objects.put(desired.bytes)
  expect(await objects.put(before.bytes)).toBe(plan.originalSha256)
  expect(await objects.put(candidate)).toBe(plan.candidateSha256)
  const objectRow = stagingRecord(
    plan,
    directory(join(admin, "objects")),
    snapshot(join(admin, "config")),
    sha256,
  )
  const { approved } = objectRow
  if (fault === "scope") mkdirSync(join(admin, "objects", "pack"))
  const current = {
    id: approved.id,
    kind: "ordinary",
    status: "approved",
    ...(await plan.refresh()),
  }
  const proposal = indexIntent(approved, current)
  if (fault === "scope") {
    expect(current.scopeSha256).not.toBe(approved.scopeSha256)
    expect(current.candidateSha256).toBe(approved.candidateSha256)
    expect(proposal).toBeNull()
    expect(snapshot(index)).toStrictEqual(before)
    expect(lstatSync(db, { throwIfNoEntry: false })).toBeUndefined()
    return
  }
  if (!proposal) throw new Error("승인 불일치")
  expect(indexIntent(approved, { ...current, scopeSha256: hash("sha256", "다른 비교") })).toBeNull()
  expect(indexIntent(approved, { ...current, candidateSha256: disk.sha256 })).toBeNull()
  expect(indexIntent(approved, { ...current, kind: "unsupported" })).toBeNull()
  const noop = { ...approved, candidateSha256: before.sha256 }
  expect(indexIntent(noop, { ...noop, kind: "ordinary", status: "approved" })).toBeNull()
  const source = await readBackup(userData, oid, format, objectRow)
  if (!source?.equals(expected)) throw new Error("선택한 원문 불일치")
  const { parent, closed, readLine, go, finish } = await launchOwner(30_000)
  try {
    parent.stdin.write(
      `${JSON.stringify({
        db,
        objectRow,
        current,
        proposal,
        fault,
        ...commands(root, objectRow, proposal, work, source.length, candidate.length),
        source: source.toString("base64"),
        next: candidate.toString("base64"),
      })}\n`,
    )
    expect(await readLine()).toBe("OBJECT")
    const stored = reopen(db).objectRow
    expect(stored).toStrictEqual(objectRow)
    expect(stored.review).toStrictEqual({
      ...sample.link,
      path: "edit",
      proof: plan.proof,
    })
    for (const privateValue of [root, sample.source.folder, diskText, indexText, partial, headText])
      expect(JSON.stringify(stored)).not.toContain(JSON.stringify(privateValue).slice(1, -1))
    if (fault === "source") sample.source.revision++
    if (fault === "work") writeFileSync(path, "다른 작업\n")
    if (fault === "source" || fault === "work") {
      const stale = evidence(root)
      await expect(sample.recheck()).rejects.toThrow("stale")
      expect(evidence(root)).toStrictEqual(stale)
      expect(reopen(db).saved).toBeUndefined()
      return
    }
    await sample.recheck()
    admit()
    go()
    const response = await readLine()
    expect(await readLine()).toBe("DONE")
    expect(await readLine()).toBe("VERIFIED")
    const { identity, sha256: compressed, mtime } = snapshot(target)
    const receipt = { identity, sha256: compressed, mtime }
    expect(response).toBe((state.kind === "new" ? "CREATED " : "REUSED ") + identity)
    if (state.kind === "loose") admit()
    const changed = fault === "record-race" && {
      ...objectRow,
      work: { ...work, sha256: before.sha256 },
    }
    if (changed) changeRecord(db, changed)
    go()
    parent.stdin.write(`${JSON.stringify(receipt)}\n`)
    if (changed) {
      expect(await readLine()).toBe("UNVERIFIED")
      expect(await closed).toEqual([0, null])
      expect(reopen(db)).toMatchObject({ objectRow: changed, saved: undefined })
      expect(snapshot(index)).toStrictEqual(before)
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
      return
    }
    expect(await readLine()).toBe("RECORDED")
    const recorded = { ...objectRow, receipt }
    expect(reopen(db).objectRow).toStrictEqual(recorded)
    if (fault === "receipt") changeRecord(db, objectRow)
    go()
    if (fault === "receipt") {
      expect(await readLine()).toBe("UNVERIFIED")
      expect(await closed).toEqual([0, null])
      expect(reopen(db).saved).toBeUndefined()
      expect(await resume()).toBe("unverified")
      expect(snapshot(index)).toStrictEqual(before)
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
      return
    }
    expect(await readLine()).toBe("INDEX")
    await verifyCopy(root, format, previous, before.bytes, candidate, oid, expected, true)
    await sample.recheck()
    expect(reopen(db)).toStrictEqual({
      objectRow: recorded,
      saved: proposal,
      binding: hash("sha256", JSON.stringify(recorded)),
      objectId: objectRow.id,
      oid,
    })
    if (fault === "binding-race") {
      const altered = { ...recorded, review: { ...recorded.review, proof: before.sha256 } }
      changeRecord(db, altered)
      go()
      expect(await readLine()).toBe("UNVERIFIED")
      expect(await closed).toEqual([0, null])
      expect(reopen(db)).toMatchObject({ objectRow: altered, saved: proposal })
      expect(snapshot(index)).toStrictEqual(before)
      expect(await resume()).toBe("unverified")
      return
    }
    if (fault === "work-identity") {
      renameSync(path, `${path}.held`)
      writeFileSync(path, disk.bytes, { flag: "wx" })
      const replacement = snapshot(path)
      expect(replacement.sha256).toBe(disk.sha256)
      expect(replacement.identity).not.toBe(disk.identity)
      go()
      expect(await readLine()).toBe("ERROR conflict")
      expect(await closed).toEqual([0, null])
      expect(reopen(db).saved).toStrictEqual(proposal)
      expect(snapshot(index)).toStrictEqual(before)
      expect(snapshot(path)).toStrictEqual(replacement)
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
      expect(await resume()).toBe("unverified")
      return
    }
    go()
    const ready = await readLine()
    if (!ready?.startsWith("READY ")) throw new Error(`잠금 실패: ${ready}`)
    const bound = ready.slice(6)
    expect(reopen(db).saved).toStrictEqual({ ...proposal, lockIdentity: bound })
    go()
    const interrupted = fault === "I1-receiving"
    if (!interrupted) {
      expect(await readLine()).toBe("PREPARED")
      go()
    }
    if (!interrupted && fault !== "I1-renamed") {
      expect(await readLine()).toBe(`PUBLISHED ${bound}`)
      expect(await readLine()).toBe("DONE")
      expect(await closed).toEqual([0, null])
    } else {
      expect(await readLine()).toBe("EXIT 91")
      expect(parent.kill()).toBe(true)
      expect(await closed).toEqual([null, "SIGTERM"])
    }
    if (interrupted) {
      expect(snapshot(index)).toStrictEqual(before)
      expect(snapshot(lock).identity).toBe(bound)
      expect(snapshot(lock).bytes).toEqual(candidate.subarray(0, candidate.length >> 1))
    } else expect(snapshot(index).identity).toBe(bound)
    expect(snapshot(path)).toStrictEqual(disk)
    const intact = evidence(root, userData)
    expect(await resume()).toEqual(
      interrupted
        ? { status: "not-applied", lock: "unverified" }
        : { status: "applied", lock: "absent" },
    )
    expect(evidence(root, userData)).toStrictEqual(intact)
    if (fault === "repack") {
      expect(dirname(root)).toBe(base)
      await run(git(root), ["repack", "-adqn"])
      expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
      expect(
        readdirSync(join(admin, "objects", "pack")).some((name) => name.endsWith(".pack")),
      ).toBe(true)
      expect(await run(git(root), ["cat-file", "blob", oid])).toEqual(expected)
      const packed = evidence(root, userData)
      expect(await resume()).toBe("unverified")
      expect(evidence(root, userData)).toStrictEqual(packed)
      return
    }
    if (fault === "reopen") {
      expect(lstatSync(join(userData, "desktop.sqlite"), { throwIfNoEntry: false })).toBeUndefined()
      using blank = openDatabase(userData)
      const version = validate(blank)
      blank.close()
      using opened = openDatabase(userData)
      expect(validate(opened)).toBe(version)
      expect(snapshot(join(userData, "desktop.sqlite")).identity).not.toBe(snapshot(db).identity)
      expect(await resume()).toEqual({ status: "applied", lock: "absent" })
      const reordered = { receipt, ...objectRow }
      changeRecord(db, reordered)
      expect(await resume()).toEqual({ status: "applied", lock: "absent" })
      trusted.workspaceId = randomUUID()
      expect(await resume()).toBe("unverified")
      trusted.workspaceId = sample.link.workspaceId
      trusted.projectId = randomUUID()
      expect(await resume()).toBe("unverified")
      trusted.projectId = sample.link.projectId
      trusted.root = repository(format).root
      expect(await resume()).toBe("unverified")
      trusted.root = root
      for (const altered of [
        { ...recorded, receipt: { ...receipt, mtime: "1" } },
        { ...recorded, review: { ...recorded.review, proof: before.sha256 } },
      ]) {
        changeRecord(db, altered)
        expect(await resume()).toBe("unverified")
      }
      return
    }
    if (fault === "I1-renamed") {
      writeFileSync(lock, "외부 작업", { flag: "wx" })
      const foreign = evidence(root, userData)
      expect(await resume()).toBe("unverified")
      expect(evidence(root, userData)).toStrictEqual(foreign)
    } else {
      const other = { ...recorded, approved: { ...approved, id: randomUUID() } }
      changeRecord(db, other)
      expect(await resume()).toBe("unverified")
      if (interrupted) {
        changeRecord(db, recorded)
        const saved = join(objects.directory, approved.candidateSha256)
        renameSync(saved, `${saved}.held`)
        const missing = evidence(root, userData)
        expect(await resume()).toBe("unverified")
        expect(evidence(root, userData)).toStrictEqual(missing)
      }
    }
  } finally {
    await finish()
  }
}

for (const format of ["sha1", "sha256"] as const) {
  test.each(["stage", "unstage"] as const)(
    `F1-7 ${format} %s 작업 파일과 다른 선택 원문을 게시하고 Git 사본과 재개봉 대조`,
    { timeout: 45_000 },
    async (action) => {
      await rehearse(format, action, "success")
    },
  )
}
test.each([
  "source",
  "work",
  "missing fan",
  "future",
  "old",
  "receipt",
  "I1-receiving",
  "I1-renamed",
])(
  "F1-7 %s 승인·영수증과 실제 잠금 및 중단 상태를 구별한다",
  { timeout: 45_000 },
  async (fault) => {
    const reuse = ["work", "future", "old", "I1-renamed"].includes(fault)
    await rehearse(reuse ? "sha256" : "sha1", reuse ? "unstage" : "stage", fault)
  },
)

test("G 범위: 같은 후보라도 승인 뒤 pack 위치가 생기면 새 범위로 거절한다", {
  timeout: 45_000,
}, async () => {
  await rehearse("sha1", "stage", "scope")
})

test.each(["record-race", "binding-race", "work-identity", "repack", "reopen"])(
  "G %s 별도 기록과 실제 게시 및 재시작 판정",
  { timeout: 45_000 },
  async (fault) => {
    await rehearse("sha1", "stage", fault)
  },
)

async function exerciseFresh(sample: Sample | Guarded, stop: string) {
  if ("userData" in sample)
    expect(
      await readBackup(sample.userData, sample.next.oid, sample.objectRow.format, sample.objectRow),
    ).toEqual(sample.source.bytes)
  const { root, db, objectRow, current, proposal, o1, i1, source, next, target, before, index } =
    sample
  const config = snapshot(join(root, ".git", "config"))
  const old = snapshot(target)
  const previous = {
    identity: old.identity,
    sha256: old.sha256,
    mtime: old.mtime,
    configId: config.identity,
    configSha256: config.sha256,
  }
  const expected = { ...objectRow, previous, proposal }
  const { parent, readLine, go, closed, finish } = await launchOwner()
  const lock = index + ".lock"
  async function prune() {
    expect(dirname(root)).toBe(base)
    expect(readdirSync(join(root, ".git", "refs"))).toEqual([])
    expect(sample.checkScope()).toBe(true)
    const listed = await run(git(root), ["prune", "--expire=2.weeks.ago", "-v"])
    expect(listed.toString()).toBe("")
  }
  try {
    parent.stdin.write(
      JSON.stringify({
        db,
        objectRow,
        current,
        proposal,
        o1,
        i1,
        previous,
        fault: stop,
        source: source.bytes.toString("base64"),
        next: next.bytes.toString("base64"),
      }) + "\n",
    )
    expect(await readLine()).toBe("OBJECT")
    expect(reopen(db).objectRow).toEqual(expected)
    go()
    expect(await readLine()).toBe("REUSED " + old.identity)
    expect(await readLine()).toBe("DONE")
    expect(await readLine()).toBe("VERIFIED")
    expect(snapshot(target)).toStrictEqual(old)
    const freshenStart = performance.now()
    go()
    const prepared = await readLine()
    const freshenMs = performance.now() - freshenStart
    expect(prepared).toBe("PREPARED")
    expect(snapshot(index)).toStrictEqual(before)
    expect(reopen(db).saved).toBeUndefined()
    go()
    expect(await readLine()).toBe("FRESHENED " + snapshot(target).mtime)
    expect(await readLine()).toBe("DONE")
    expect(await readLine()).toBe("RECEIVED")
    const fresh = snapshot(target)
    expect(BigInt(fresh.mtime)).toBeGreaterThan(BigInt(old.mtime))
    expect(fresh).toStrictEqual({ ...old, mtime: fresh.mtime })
    expect(reopen(db).objectRow).toStrictEqual(expected)
    const stored = { ...expected, freshened: fresh.mtime }
    if (stop !== "received") {
      go()
      expect(await readLine()).toBe("RECORDED")
      expect(reopen(db).objectRow).toStrictEqual(stored)
      expect(reopen(db).saved).toBeUndefined()
    }
    if (stop === "received" || stop === "recorded") {
      expect(parent.kill()).toBe(true)
      expect(await closed).toEqual([null, "SIGTERM"])
      const rows = reopen(db)
      expect(rows.objectRow).toStrictEqual(stop === "recorded" ? stored : expected)
      expect(rows.saved).toBeUndefined()
      expect(snapshot(index)).toStrictEqual(before)
      expect(snapshot(target)).toStrictEqual(fresh)
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
      return
    }
    if (stop === "lost") {
      changeRecord(db, expected)
      go()
      expect(await readLine()).toBe("UNVERIFIED")
      expect(await closed).toEqual([0, null])
      expect(reopen(db).saved).toBeUndefined()
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
      expect(snapshot(index)).toStrictEqual(before)
      expect(snapshot(target)).toStrictEqual(fresh)
      return
    }
    go()
    expect(await readLine()).toBe("INDEX")
    expect(reopen(db)).toEqual({
      objectRow: stored,
      saved: proposal,
      objectId: objectRow.id,
      oid: objectRow.oid,
    })
    if (stop === "original") {
      expect(parent.kill()).toBe(true)
      expect(await closed).toEqual([null, "SIGTERM"])
      expect(snapshot(index)).toStrictEqual(before)
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
      return
    }
    go(freshenMs)
    const ready = await readLine()
    if (!ready?.startsWith("READY ")) throw new Error("잠금 준비 실패: " + ready)
    const id = ready.slice(6)
    const bound = { ...proposal, lockIdentity: id }
    expect(reopen(db).saved).toStrictEqual(bound)
    go()
    expect(await readLine()).toBe("PREPARED")
    if (stop === "success") await prune()
    expect(snapshot(target)).toStrictEqual(fresh)
    go()
    const held = target + ".held"
    if (stop === "after-index") {
      expect(await readLine()).toBe("INDEXED")
      renameSync(target, held)
      go()
      expect(await readLine()).toBe("ERROR unverified")
      expect(await readLine()).toBe("UNVERIFIED")
    } else {
      expect(await readLine()).toBe("PUBLISHED " + id)
      expect(await readLine()).toBe("DONE")
    }
    expect(await closed).toEqual([0, null])
    const published = snapshot(index)
    expect(published.identity).toBe(id)
    expect(published.bytes).toEqual(next.bytes)
    expect(published.mtime).toBe(before.mtime)
    expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
    const rows = reopen(db)
    expect(rows.saved).toStrictEqual(bound)
    expect(rows.objectRow).toStrictEqual(stored)
    const result = confirmIndexIntent(rows.saved, current, {
      identity: id,
      bytes: published.bytes,
      mtime: published.mtime,
      lockIdentity: null,
    })
    expect(result.index).toBe("candidate")
    expect(recover(present(target, sample.temp), result.index)).toBe(
      stop === "after-index" ? "unverified" : "applied",
    )
    if (stop === "after-index") {
      expect(snapshot(held)).toStrictEqual(fresh)
      return
    }
    await prune()
    expect(snapshot(target)).toStrictEqual(fresh)
    expect(await run(git(root), ["cat-file", "blob", objectRow.oid])).toEqual(work)
    await sample.verifyCopy()
  } finally {
    await finish()
    expect(sample.checkScope()).toBe(true)
  }
}

function evidence(...roots: string[]) {
  return roots.map((root) =>
    ["", ...readdirSync(root, { recursive: true, encoding: "utf8" }).sort()].map((name) => {
      const path = join(root, name)
      const stat = lstatSync(path, { bigint: true })
      return [
        name,
        stat.dev,
        stat.ino,
        stat.mode,
        stat.nlink,
        stat.mtimeNs,
        stat.isFile() && readFileSync(path),
      ]
    }),
  )
}

function observation(sample: Guarded, rows: ReturnType<typeof reopen>) {
  const { current, index, target, temp } = sample
  const { identity, bytes, mtime } = snapshot(index)
  const result = confirmIndexIntent(rows.saved, current, {
    identity,
    bytes,
    mtime,
    lockIdentity: lstatSync(index + ".lock", { throwIfNoEntry: false })
      ? snapshot(index + ".lock").identity
      : null,
  })
  if (
    !isDeepStrictEqual(rows.objectRow.proposal, sample.proposal) ||
    rows.objectId !== sample.objectRow.id ||
    rows.oid !== sample.objectRow.oid ||
    rows.restore?.receipt === null ||
    lstatSync(temp, { throwIfNoEntry: false }) ||
    result.index === "unverified"
  )
    return { status: "unverified" }
  if (!lstatSync(dirname(target), { throwIfNoEntry: false })?.isDirectory() || !sample.checkScope())
    return { status: "scope mismatch" }
  const intact = present(target, temp)
  if (result.index !== "candidate" || intact) return { status: recover(intact, result.index) }
  return { status: "published, object unverified" }
}

async function available(sample: Guarded, rows: ReturnType<typeof reopen>) {
  const { previous, freshened, proposal, ...row } = rows.objectRow
  if (!previous || !freshened || !proposal || !isDeepStrictEqual(row, sample.objectRow)) return
  try {
    return await readBackup(sample.userData, sample.next.oid, sample.objectRow.format, row)
  } catch (error) {
    if (!(error instanceof DesktopError && ["conflict", "io"].includes(error.code))) throw error
  }
}

async function observe(sample: Guarded) {
  const rows = reopen(sample.db)
  const result = observation(sample, rows)
  if (result.status !== "published, object unverified") return result
  return { ...result, backup: !!(await available(sample, rows)) }
}

async function checkObservation(sample: Guarded, expected: object) {
  const before = evidence(sample.root, sample.userData)
  expect(await observe(sample)).toStrictEqual(expected)
  expect(evidence(sample.root, sample.userData)).toStrictEqual(before)
}

async function missingBlob(format: Format) {
  const sample = await guardedFixture(format)
  await exerciseFresh(sample, "protected")
  renameSync(sample.target, sample.target + ".held")
  return sample
}

async function proposeRestore(sample: Guarded) {
  const { db, target, objectRow, o1 } = sample
  const bound = reopen(db)
  const missing = () =>
    !lstatSync(target, { throwIfNoEntry: false }) &&
    observation(sample, bound).status === "published, object unverified"
  if (bound.restore || !missing() || !(await available(sample, bound)))
    throw new Error("복원 근거 없음")
  const token = randomUUID()
  let consumed = false
  async function confirm(received?: string, fault?: "race" | "created" | "linked" | (() => void)) {
    if (consumed) return "blocked"
    consumed = true
    if (received !== token || token === objectRow.o1Token) return "blocked"
    const bytes = await available(sample, bound)
    if (!bytes || !isDeepStrictEqual(reopen(db), bound) || !missing()) return "blocked"
    const { parent, readLine, closed, go, finish } = await launchOwner()
    try {
      const request = {
        db,
        objectRow: bound.objectRow,
        proposal: bound.saved,
        restore: token,
        fault: fault === "created" || fault === "linked" ? fault : undefined,
        o1: o1.replace(objectRow.o1Token, token),
        source: bytes.toString("base64"),
      }
      parent.stdin.write(JSON.stringify(request) + "\n")
      expect(await readLine()).toBe("RESTORE")
      const restore = { id: sample.proposal.id, token, receipt: null }
      // 새 부모가 의도를 커밋한 뒤, 이번 O1을 허용하는 마지막 경계에서 다시 확인한다.
      if (typeof fault === "function") fault()
      const checked = await available(sample, bound)
      expect(reopen(db)).toStrictEqual({ ...bound, restore })
      if (!checked?.equals(bytes) || !missing()) return "blocked"
      if (fault === "race") copyFileSync(target + ".held", target)
      const competitor = fault === "race" && snapshot(target)
      go()
      const reply = await readLine()
      if (reply === "EXIT 91") {
        expect(parent.kill()).toBe(true)
        expect(await closed).toEqual([null, "SIGTERM"])
        expect(reopen(db)).toStrictEqual({ ...bound, restore })
        return "unverified"
      }
      const published = snapshot(target)
      expect(reply).toBe((competitor ? "REUSED " : "CREATED ") + published.identity)
      if (competitor) expect(published).toStrictEqual(competitor)
      expect(await readLine()).toBe("DONE")
      expect(await closed).toEqual([0, null])
      expect(reopen(db)).toStrictEqual({ ...bound, restore: { ...restore, receipt: reply } })
      expect(await observe(sample)).toStrictEqual({ status: "applied" })
      if (reply === "REUSED " + published.identity) return "reused"
      await sample.verifyCopy()
      return "restored"
    } finally {
      await finish()
    }
  }
  return { token, confirm }
}

async function blocked(sample: Guarded, attempt: () => Promise<string>) {
  const before = evidence(sample.root, sample.userData)
  expect(await attempt()).toBe("blocked")
  expect(evidence(sample.root, sample.userData)).toStrictEqual(before)
}

for (const format of ["sha1", "sha256"] as const) {
  test.each(["received", "recorded", "lost", "after-index", "success"])(
    "I1F " + format + " %s: 보관 시각 영수증과 인덱스 게시를 구별하고 일반 정리와 대조한다",
    async (stop) => {
      await exerciseFresh(await fixture(format, true, true), stop)
    },
  )

  test.each([
    ["C1", "conflict"],
    ["C2", "io"],
  ])("보호 %s " + format + " 손상·누락 보관본은 최초 의도 기록 전에 거절한다", async (_, code) => {
    const sample = await guardedFixture(format)
    const original = snapshot(sample.target)
    if (code === "conflict") writeFileSync(sample.backup, "훼손")
    else renameSync(sample.backup, sample.backup + ".held")
    await expect(exerciseFresh(sample, "protected")).rejects.toMatchObject({ code })
    expect(lstatSync(sample.db, { throwIfNoEntry: false })).toBeUndefined()
    expect(lstatSync(sample.index + ".lock", { throwIfNoEntry: false })).toBeUndefined()
    expect(snapshot(sample.target)).toStrictEqual(original)
    expect(snapshot(sample.index)).toStrictEqual(sample.before)
  })

  test("보호 C3·C4 " + format + " 기록 불일치 또는 사본 훼손은 복구 근거가 아니다", async () => {
    const sample = await missingBlob(format)
    const recorded = reopen(sample.db).objectRow
    for (const change of [
      { backup: { ...recorded.backup, length: 0 } },
      { oid: hash(format, old) },
      { format: format === "sha1" ? "sha256" : "sha1" },
      { backup: { ...recorded.backup, sha256: recorded.previous.sha256 } },
    ]) {
      changeRecord(sample.db, { ...recorded, ...change })
      await checkObservation(sample, { status: "published, object unverified", backup: false })
    }
    changeRecord(sample.db, recorded)
    writeFileSync(sample.backup, "훼손")
    await checkObservation(sample, { status: "published, object unverified", backup: false })
  })

  test("보호 C5 " + format + " 원문과 fan이 함께 사라져도 폴더를 다시 만들지 않는다", async () => {
    const sample = await guardedFixture(format)
    await exerciseFresh(sample, "protected")
    const fan = dirname(sample.target)
    renameSync(sample.target, join(sample.root, "object.held"))
    expect(readdirSync(fan)).toEqual([])
    renameSync(fan, fan + ".held")
    await checkObservation(sample, { status: "scope mismatch" })
    expect(lstatSync(fan, { throwIfNoEntry: false })).toBeUndefined()
  })

  test("보호 C6 " + format + " 잠금 전 중단한 원래 인덱스는 미적용이다", async () => {
    const sample = await guardedFixture(format)
    await exerciseFresh(sample, "original")
    await checkObservation(sample, { status: "not-applied" })
  })

  test("보호 C6·C7·C8 " + format + " 같은 범위·후보의 보관본만 쓰기 없이 확인한다", async () => {
    const sample = await guardedFixture(format)
    await exerciseFresh(sample, "protected")
    await checkObservation(sample, { status: "applied" })
    renameSync(sample.target, sample.target + ".held")
    await checkObservation(sample, { status: "published, object unverified", backup: true })
    for (const change of [{ id: randomUUID() }, { rootIdentity: directory(sample.userData) }]) {
      const current = { ...sample.current, ...change }
      await checkObservation({ ...sample, current }, { status: "unverified" })
    }
    writeFileSync(sample.index, sample.before.bytes)
    await checkObservation(sample, { status: "unverified" })
  })

  test("복원 D1 " + format + " 미확인·잘못된 동의·중복 제출은 쓰지 않는다", async () => {
    const sample = await missingBlob(format)
    for (const value of [undefined, randomUUID(), sample.objectRow.o1Token]) {
      const request = await proposeRestore(sample)
      await blocked(sample, () => request.confirm(value))
      await blocked(sample, () => request.confirm(request.token))
    }
  })

  test("복원 D2 " + format + " 같은 이름을 이미 차지한 파일은 교체하지 않는다", async () => {
    const sample = await missingBlob(format)
    const { target } = sample
    for (const kind of ["same", "different", "empty", "held"]) {
      const request = await proposeRestore(sample)
      if (kind === "held") renameSync(target + ".held", target)
      else if (kind === "same") copyFileSync(target + ".held", target)
      else writeFileSync(target, kind === "empty" ? "" : deflateSync(old), { flag: "wx" })
      await blocked(sample, () => request.confirm(request.token))
      await expect(proposeRestore(sample)).rejects.toThrow("복원 근거 없음")
      renameSync(target, target + "." + kind)
    }
  })

  test("복원 D2 " + format + " 확인 직후의 선점은 재관찰하되 복원으로 세지 않는다", async () => {
    const sample = await missingBlob(format)
    const request = await proposeRestore(sample)
    const held = snapshot(sample.target + ".held")
    const index = snapshot(sample.index)
    expect(await request.confirm(request.token, "race")).toBe("reused")
    expect(reopen(sample.db).restore?.receipt).toBe("REUSED " + snapshot(sample.target).identity)
    expect(snapshot(sample.target + ".held")).toStrictEqual(held)
    expect(snapshot(sample.index)).toStrictEqual(index)
    await checkObservation(sample, { status: "applied" })
  })

  testMutation(
    "복원 D3 " + format + " 인덱스 교체와 외부 잠금 뒤에는 새 확인이 필요하다",
    15_000,
    async () => {
      const sample = await missingBlob(format)
      const { index } = sample
      const lock = index + ".lock"
      const first = await proposeRestore(sample)
      renameSync(index, index + ".held")
      copyFileSync(index + ".held", index)
      await blocked(sample, () => first.confirm(first.token))
      renameSync(index, index + ".other")
      renameSync(index + ".held", index)
      await blocked(sample, () => first.confirm(first.token))
      const second = await proposeRestore(sample)
      writeFileSync(lock, "외부 잠금", { flag: "wx" })
      await blocked(sample, () => second.confirm(second.token))
      renameSync(lock, lock + ".held")
      await blocked(sample, () => second.confirm(second.token))
      const renewed = await proposeRestore(sample)
      expect(await renewed.confirm(renewed.token)).toBe("restored")
      expect(readFileSync(lock + ".held", "utf8")).toBe("외부 잠금")
    },
  )

  testMutation(
    "복원 D4 " + format + " 확인한 뒤 보관본이 훼손되면 O1 전에 중단한다",
    10_000,
    async () => {
      const sample = await missingBlob(format)
      const request = await proposeRestore(sample)
      writeFileSync(sample.backup, "훼손")
      await blocked(sample, () => request.confirm(request.token))
      await checkObservation(sample, { status: "published, object unverified", backup: false })
    },
  )

  for (const name of ["index", "backup"] as const) {
    testMutation(
      `복원 D3·D4 ${format} 새 부모가 동의를 기록한 뒤 ${name} 변경은 미결로 보존한다`,
      15_000,
      async () => {
        const sample = await missingBlob(format)
        const request = await proposeRestore(sample)
        const fan = dirname(sample.target)
        const before = evidence(fan)
        const result = await request.confirm(request.token, () => {
          writeFileSync(sample[name], "외부 변경")
        })
        expect(result).toBe("blocked")
        expect(readFileSync(sample[name], "utf8")).toBe("외부 변경")
        expect(reopen(sample.db).restore?.receipt).toBeNull()
        expect(lstatSync(sample.target, { throwIfNoEntry: false })).toBeUndefined()
        expect(evidence(fan)).toStrictEqual(before)
        await checkObservation(sample, { status: "unverified" })
        await blocked(sample, () => request.confirm(request.token))
      },
    )
  }

  test("복원 D5 " + format + " 없거나 정체가 바뀐 fan에는 쓰지 않는다", async () => {
    const sample = await missingBlob(format)
    const fan = dirname(sample.target)
    const missing = await proposeRestore(sample)
    const changed = await proposeRestore(sample)
    renameSync(fan, fan + ".held")
    await blocked(sample, () => missing.confirm(missing.token))
    expect(lstatSync(fan, { throwIfNoEntry: false })).toBeUndefined()
    renameSync(mkdtempSync(join(sample.root, "other-")), fan)
    expect(directory(fan)).not.toBe(sample.objectRow.fan)
    await blocked(sample, () => changed.confirm(changed.token))
    await checkObservation(sample, { status: "scope mismatch" })
  })

  for (const fault of ["created", "linked"] as const) {
    testMutation(
      `복원 D6 ${format} O1 ${fault} 종료 뒤 미결 기록과 잔류물을 보존한다`,
      15_000,
      async () => {
        const sample = await missingBlob(format)
        const request = await proposeRestore(sample)
        const held = snapshot(sample.target + ".held")
        const index = snapshot(sample.index)
        const backup = snapshot(sample.backup)
        expect(await request.confirm(request.token, fault)).toBe("unverified")
        const temp = join(dirname(sample.target), `.omp-${request.token}.tmp`)
        expect(lstatSync(sample.temp, { throwIfNoEntry: false })).toBeUndefined()
        checkResidue(sample.target, temp, fault === "created")
        expect(reopen(sample.db).restore).toStrictEqual({
          id: sample.proposal.id,
          token: request.token,
          receipt: null,
        })
        expect(snapshot(sample.target + ".held")).toStrictEqual(held)
        expect(snapshot(sample.index)).toStrictEqual(index)
        expect(snapshot(sample.backup)).toStrictEqual(backup)
        const before = evidence(sample.root, sample.userData)
        await checkObservation(sample, { status: "unverified" })
        expect(await request.confirm(request.token)).toBe("blocked")
        await expect(proposeRestore(sample)).rejects.toThrow("복원 근거 없음")
        expect(evidence(sample.root, sample.userData)).toStrictEqual(before)
      },
    )
  }

  testMutation(
    "복원 D7·D8 " + format + " 새 동의와 새 O1으로 같은 객체만 복원한다",
    15_000,
    async () => {
      const sample = await missingBlob(format)
      const index = snapshot(sample.index)
      const held = snapshot(sample.target + ".held")
      const backup = snapshot(sample.backup)
      const request = await proposeRestore(sample)
      expect(request.token).not.toBe(sample.objectRow.o1Token)
      expect(await request.confirm(request.token)).toBe("restored")
      expect(snapshot(sample.index)).toStrictEqual(index)
      expect(snapshot(sample.target + ".held")).toStrictEqual(held)
      expect(snapshot(sample.backup)).toStrictEqual(backup)
      expect(snapshot(sample.target).identity).not.toBe(held.identity)
      expect(sample.checkScope()).toBe(true)
      await checkObservation(sample, { status: "applied" })
      await blocked(sample, () => request.confirm(request.token))
    },
  )
}
