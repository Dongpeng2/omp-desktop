import { createHash } from "node:crypto"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { DesktopError } from "../ipc"
import { directory, file, read, stamp } from "../protection/git-index"
import { candidate } from "./candidate"
import { directGit, candidate as oracle } from "./candidate-oracle.fixture"
import { gitCommand, run } from "./command"
import { decodeRawIndex } from "./flags"

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")

function pinnedGit() {
  const stat = lstatSync(directGit, { bigint: true, throwIfNoEntry: false })
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !stat?.isFile() ||
    !stat.ino ||
    stat.size !== 4383048n ||
    realpathSync.native(directGit) !== directGit ||
    sha256(read(directGit, stat)) !==
      "1a0043555d254618f2d56c936c3d9a1fbfb878bc878416a133c346bc7835eda9"
  )
    throw new Error("비교 차단: 고정 Git for Windows 2.55.0.windows.3 x64가 필요합니다.")
  return stamp(stat)
}

type Format = "sha1" | "sha256"
const empty = { mode: "100644", bytes: Buffer.alloc(0) }
const kept = { mode: "100644", bytes: Buffer.from("kept\n") }
const changed = { mode: "100755", bytes: Buffer.from("수정\r\n마지막") }

// E5의 기준 래퍼로 얻은 원시 바이트 SHA-256. A는 빈 파일, B는 kept, C는 A의 교체본이다.
const baseline = {
  sha1: {
    config: "74c63b4eae3533b3ff4c0e285897778464d6c04815c33457729279ded1e2a947",
    hashA: "9ca990ad213db6735ea35d90b25433efd2e35300a1a42469eeed91c2d62ae235",
    hashB: "27cb0a2ced0a65b39e8fcb25fd2922e7f10cab4b498dac956b6430797bd5bfa5",
    hashC: "a00200e10d509a2d45e3ed2695569b7a8f976ca07b1ccbb3d47c5a5c6116ab78",
    a: "c7e5c6ce6308ddfc0adf4c2da4ada97d28afda4eb260c4865a9665d2562b0405",
    b: "1d753f6c8dbcbe353d56cd2ed35f8850343cbaccc00a2e3db1699078b6d0650e",
    ab: "b1f969f540cfdad3cfe1a1f7aea2f935f4e8596126f8ec7caf571bfed4aa1007",
    cb: "c8412302644d81e9019888fd4221fbe6b07f42e0fe0b3af87916ffd4e7f7535d",
    none: "79dc0d556c3c637aad3efa1d3a1906e5abea7aa1ffdbb3d3ed9932eec3bf6954",
  },
  sha256: {
    config: "7b63ca52e167de317b9a77f18ff2009c61ee67f9bd2774dd652575813644130d",
    hashA: "20985fa0191da5a38994aad5c861738b04d17174e29995b9f9d0b6125e5edc93",
    hashB: "bf219eb684c7ffef9d23c70c186c07a8399f815b74d91c8a493ee4027b753d69",
    hashC: "8acd1df6c376ff5150bd2744bd80b8c47365037c02d7d3c873d2100bb3114877",
    a: "10cf0c439221d18e668da490fc64bdcfb7d2d8d5486baf0cd5c56e3ccba41558",
    b: "775993ceffda253bfb20f171f55ba173b97eb08f4eb54728c3ce7b932b132f73",
    ab: "f4a35dd1b4f521b3b88adb5a50b929aa7a1a2cf22fa467871f1d9fc6ea9ca138",
    cb: "a0425eb3f2dd1711d4502bbd59461cd908ef65cb30669848e95941861971e9c2",
    none: "b4f68a670e877b00d90b19fcaac2df30216c3067ab6e4f3f9517cac4664b5e82",
  },
}

async function fixture(format: Format) {
  const version = pinnedGit()
  const temp = tmpdir()
  expect(temp).toMatch(/^[a-z]:\\/i)
  const parent = realpathSync.native(temp)
  expect(parent).toMatch(/^[a-z]:\\/i)
  const base = mkdtempSync(join(parent, "omp-candidate-"))
  const owner = directory(base)
  const cwd = join(base, "work")
  const folder = join(base, "private")
  const home = join(base, "home")
  const index = join(base, "original")
  for (const path of [cwd, folder, home]) mkdirSync(path)
  const privateId = directory(folder)
  const workId = directory(cwd)
  onTestFinished(() => {
    expect(directory(base)).toBe(owner)
    expect(directory(folder)).toBe(privateId)
    expect(directory(cwd)).toBe(workId)
    expect(readdirSync(folder)).toEqual([])
    rmSync(base, { recursive: true })
  })
  async function command(args: string[], copy = index) {
    expect(directory(base)).toBe(owner)
    expect(directory(cwd)).toBe(workId)
    const { args: prefix, options } = gitCommand(cwd)
    prefix.push("--no-replace-objects", "--literal-pathspecs", "-c", "core.ignorecase=false")
    if (args[0] !== "init") prefix.push(`--git-dir=${join(cwd, ".git")}`, `--work-tree=${cwd}`)
    const env = {
      ...options.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: home,
      GIT_INDEX_FILE: copy,
    }
    const stat = lstatSync(directGit, { bigint: true })
    expect(stat.isFile() && realpathSync.native(directGit) === directGit && stamp(stat)).toBe(
      version,
    )
    return run({ executable: directGit, args: prefix, options: { ...options, env } }, args)
  }
  await command(["init", "-q", "--template=", "-b", "main", `--object-format=${format}`])
  function save(path: string, bytes: Buffer) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), bytes, { flag: "wx" })
  }
  // write-tree가 실제 객체를 검사하도록 짧은 합성 파일로 필요한 blob을 먼저 넣는다.
  save("empty", empty.bytes)
  save("kept", kept.bytes)
  save("changed", changed.bytes)
  await command(["add", "--", "empty", "kept", "changed"])
  let copies = 0
  async function readback(bytes: Buffer, baseTree?: string) {
    const copy = join(base, `verify-${copies++}`)
    writeFileSync(copy, bytes, { flag: "wx" })
    const listed = (await command(["ls-files", "--stage", "-z"], copy)).toString()
    let diff: string | undefined
    if (baseTree) {
      const args = ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", baseTree]
      diff = (await command(args, copy)).toString()
    }
    // write-tree가 TREE를 다시 채울 수 있으므로 마지막에 사본에만 실행한다.
    const tree = (await command(["write-tree"], copy)).toString()
    expect(tree).toMatch(format === "sha1" ? /^[a-f0-9]{40}\n$/ : /^[a-f0-9]{64}\n$/)
    return { listed, diff, tree }
  }
  async function check(
    original: Buffer | undefined,
    path: string,
    desired: typeof empty | null,
    names: string[],
    comparison?: { index: string; hash?: string } | { tree: string; diff: string },
  ) {
    const prior = comparison && "index" in comparison ? comparison : undefined
    const against = comparison && "tree" in comparison ? comparison : undefined
    const request = { format, original, path, desired }
    const before = original && sha256(original)
    let metadata: string[] | undefined
    const expected = await oracle({
      ...request,
      folder,
      gitCommand(cwd) {
        if (prior && !metadata)
          metadata = ["config", "HEAD"].map((name) => {
            const path = join(dirname(cwd), "admin", name)
            return sha256(read(path, file(path)))
          })
        return gitCommand(cwd)
      },
    })
    const actual = candidate(request)
    if (prior) {
      expect(metadata).toEqual([
        baseline[format].config,
        "28d25bf82af4c0e2b72f50959b2beb859e3e60b9630a5e8c603dad4ddb2b6e80",
      ])
      // 대조군은 Git의 stdout 전체가 OID와 LF인지 검사한 뒤에만 OID를 반환한다.
      if (prior.hash) expect(sha256(`${actual.oid}\n`)).toBe(prior.hash)
      else expect(actual.oid).toBeNull()
      expect(sha256(actual.bytes)).toBe(prior.index)
    }
    expect(actual.oid).toBe(expected.oid)
    expect(actual.bytes.equals(expected.bytes), path).toBe(true)
    expect(original && sha256(original)).toBe(before)
    const result = await readback(actual.bytes, against?.tree)
    if (against) {
      expect(result).toEqual(await readback(expected.bytes, against.tree))
      expect(result.diff).toBe(against.diff)
      const tree = result.tree.trim()
      expect(tree === against.tree).toBe(against.diff === "")
      if (!names.length) expect(tree).toBe(createHash(format).update("tree 0\0").digest("hex"))
    }
    const rows = result.listed.split("\0")
    expect(rows.pop()).toBe("")
    expect(rows.map((row) => row.slice(row.indexOf("\t") + 1))).toEqual(names)
    if (desired) expect(rows).toContain(`${desired.mode} ${actual.oid} 0\t${path}`)
    return actual.bytes
  }
  return { folder, command, save, check, index }
}

for (const format of ["sha1", "sha256"] as const) {
  test(`R09-AC1 ${format} 일반 파일의 생성·교체·삭제가 기존 Git E5 요약 30건과 같다`, async () => {
    const { check } = await fixture(format)
    const ref = baseline[format]
    const a = "-한글 [a].txt"
    const b = "b/kept"
    const firstA = { index: ref.a, hash: ref.hashA }
    const one = await check(undefined, a, empty, [a], firstA)
    const other = await check(undefined, b, kept, [b], { index: ref.b, hash: ref.hashB })
    const both = await check(other, a, empty, [a, b], { index: ref.ab, hash: ref.hashA })
    await check(one, b, kept, [a, b], { index: ref.ab, hash: ref.hashB })
    await check(both, a, changed, [a, b], { index: ref.cb, hash: ref.hashC })
    const zero = await check(one, a, null, [], { index: ref.none })
    await check(both, a, null, [b], { index: ref.b })
    await check(zero, a, empty, [a], firstA)
  })

  test(`R09-AC1 ${format} Git과 경계 이름의 순서·긴 UTF-8 이름 길이 및 패딩이 같다`, async () => {
    const { check } = await fixture(format)
    const names = ["a-b", "a.b", "한글"]
    let bytes: Buffer | undefined
    for (const [i, path] of names.entries()) {
      bytes = await check(bytes, path, kept, names.slice(0, i + 1))
    }
    names.splice(2, 0, "a/b")
    bytes = await check(bytes, "a/b", empty, names)
    const prefix = `${"x".repeat(255)}/`.repeat(15)
    const paths = ["a".repeat(254), "b".repeat(255), `${"c".repeat(254)}/z`]
    for (const [i, suffix] of paths.entries()) {
      const path = prefix + suffix
      names.splice(3 + i, 0, path)
      bytes = await check(bytes, path, kept, names)
    }
  })

  test(`R09-AC1 ${format} 마지막 ITA를 Stage할 때만 Git처럼 v3에서 v2로 낮춘다`, async () => {
    const { command, save, index, check } = await fixture(format)
    save("one", kept.bytes)
    save("two", changed.bytes)
    await command(["add", "-N", "--", "one", "two"])
    const names = ["changed", "empty", "kept", "one", "two"]
    const first = await check(readFileSync(index), "one", kept, names)
    expect(first.readUInt32BE(4)).toBe(3)
    const last = await check(first, "two", changed, names)
    expect(last.readUInt32BE(4)).toBe(2)
  })

  test(`R09-AC1 ${format} Git처럼 TREE 부모만 무효화하고 형제·다른 플래그를 유지한다`, async () => {
    const { command, save, index, check, folder } = await fixture(format)
    const target = "a/sub/empty"
    const paths = ["a/other/kept", target, "a/sub/kept", "b/kept"]
    for (const path of paths) save(path, path === target ? empty.bytes : kept.bytes)
    await command(["add", "--", ...paths])
    await command(["update-index", "--skip-worktree", "kept"])
    await command(["update-index", "--assume-unchanged", "changed"])
    await command(["write-tree"])
    const original = readFileSync(index)
    const before = decodeRawIndex(original, format).tree
    const names = [...paths, "changed", "empty", "kept"]
    const replaced = await check(original, target, changed, names)
    const removed = await check(
      original,
      target,
      null,
      names.filter((name) => name !== target),
    )
    const added = await check(original, "a/sub/new", empty, [
      ...paths.slice(0, 3),
      "a/sub/new",
      ...names.slice(3),
    ])
    expect(before.map((node) => node.prefix)).toEqual(["", "a/", "a/sub/", "a/other/", "b/"])
    for (const bytes of [replaced, removed, added]) {
      expect(decodeRawIndex(bytes, format).tree).toEqual(
        before.map((node) =>
          target.startsWith(node.prefix) ? { ...node, entries: -1, oid: "" } : node,
        ),
      )
    }
    for (const path of ["a/sub", "A/other/new", "kept", "changed"]) {
      const request = { original, format, path, desired: changed }
      await expect(oracle({ ...request, folder, gitCommand }), path).rejects.toThrow(DesktopError)
      expect(() => candidate(request), path).toThrow(DesktopError)
    }
    expect(readFileSync(index)).toEqual(original)
  })

  test(`R09-AC1 ${format} 모드만 변경·같은 OID 재지정 후 무효 조상의 유효한 자식을 갱신한다`, async () => {
    const { command, save, index, check } = await fixture(format)
    const path = "a/kept"
    const child = "a/sub/only"
    const names = [path, child, "changed", "empty", "kept"]
    save(path, kept.bytes)
    save(child, kept.bytes)
    await command(["add", "--", path, child])
    const tree = (await command(["write-tree"])).toString().trim()
    const original = readFileSync(index)
    const before = decodeRawIndex(original, format)
    const oid = before.entries[0]?.oid
    expect(before.tree.map((node) => [node.prefix, node.entries])).toEqual([
      ["", 5],
      ["a/", 2],
      ["a/sub/", 1],
    ])
    const executable = { ...kept, mode: "100755" }
    await check(original, path, executable, names, {
      tree,
      diff: `:100644 100755 ${oid} ${oid} M\0${path}\0`,
    })
    const same = await check(original, path, kept, names, { tree, diff: "" })
    expect(decodeRawIndex(same, format).tree).toEqual(
      before.tree.map((node) =>
        node.prefix === "a/sub/" ? node : { ...node, entries: -1, oid: "" },
      ),
    )
    const updated = await check(same, child, executable, names, {
      tree,
      diff: `:100644 100755 ${oid} ${oid} M\0${child}\0`,
    })
    expect(decodeRawIndex(updated, format).tree.map((node) => node.entries)).toEqual([-1, -1, -1])
    expect(readFileSync(index)).toEqual(original)
  })

  test(`R09-AC1 ${format} 중첩 TREE의 마지막 파일을 지우면 Git과 같은 빈 트리가 된다`, async () => {
    const { command, save, index, check } = await fixture(format)
    const path = "a/sub/only"
    save(path, kept.bytes)
    await command(["add", "--", path])
    await command(["update-index", "--force-remove", "--", "changed", "empty", "kept"])
    const tree = (await command(["write-tree"])).toString().trim()
    const original = readFileSync(index)
    const before = decodeRawIndex(original, format)
    expect(before.tree.map((node) => node.entries)).toEqual([1, 1, 1])
    const removed = await check(original, path, null, [], {
      tree,
      diff: `:100644 000000 ${before.entries[0]?.oid} ${"0".repeat(tree.length)} D\0${path}\0`,
    })
    expect(decodeRawIndex(removed, format).tree).toEqual(
      before.tree.map((node) => ({ ...node, entries: -1, oid: "" })),
    )
    expect(readFileSync(index)).toEqual(original)
  })

  test(`R09-AC1 ${format} Git이 읽는 skipHash·v4·EOIE 사본도 후보로 변환하지 않는다`, async () => {
    const { command, index, folder } = await fixture(format)
    const clean = readFileSync(index)
    const listed = await command(["ls-files", "--stage", "-z"])
    const width = format === "sha1" ? 20 : 32
    for (const [kind, args] of Object.entries({
      skipHash: ["-c", "index.skipHash=true", "update-index", "--force-write-index"],
      v4: ["update-index", "--index-version=4"],
      EOIE: ["-c", "index.recordEndOfIndexEntries=true", "update-index", "--force-write-index"],
    })) {
      const copy = `${index}-${kind}`
      writeFileSync(copy, clean, { flag: "wx" })
      await command(args, copy)
      const original = readFileSync(copy)
      expect(await command(["ls-files", "--stage", "-z"], copy)).toEqual(listed)
      const body = original.subarray(0, -width)
      const checksum = original.subarray(-width)
      if (kind === "skipHash") {
        expect(body).toEqual(clean.subarray(0, -width))
        expect(checksum).toEqual(Buffer.alloc(width))
      } else {
        expect(checksum).toEqual(createHash(format).update(body).digest())
        if (kind === "v4") expect(body.readUInt32BE(4)).toBe(4)
        else {
          const extension = body.subarray(-12 - width)
          expect(extension.toString("ascii", 0, 4)).toBe("EOIE")
          expect(extension.readUInt32BE(4)).toBe(4 + width)
          expect(extension.readUInt32BE(8)).toBe(clean.length - width)
          expect(extension.subarray(12)).toEqual(createHash(format).digest())
          expect(body.subarray(0, -extension.length)).toEqual(clean.subarray(0, -width))
        }
      }
      const request = { original, format, path: "kept", desired: changed }
      await expect(oracle({ ...request, folder, gitCommand }), kind).rejects.toThrow(DesktopError)
      expect(() => candidate(request), kind).toThrow(DesktopError)
      expect(original).toEqual(readFileSync(copy))
    }
    expect(readFileSync(index)).toEqual(clean)
  })

  test(`R09-AC1 ${format} Git 대조군이 거부하는 별칭·경로 충돌·취소를 거부한다`, async () => {
    const { folder, index } = await fixture(format)
    const original = readFileSync(index)
    const invalid = [
      "../kept",
      ".Git/config",
      "git~1/index",
      "name:stream",
      "nul.txt",
      "a/.",
      "a./b",
      "a//b",
      "a\\b",
      "a\0b",
      "x".repeat(256),
      "KEPT",
      "kept/sub",
    ]
    for (const path of [...invalid, "cancelled"]) {
      const signal = path === "cancelled" ? AbortSignal.abort() : undefined
      const request = { original, format, path, desired: kept, signal }
      await expect(oracle({ ...request, folder, gitCommand }), path).rejects.toThrow(DesktopError)
      expect(() => candidate(request), path).toThrow(DesktopError)
    }
    expect(readFileSync(index)).toEqual(original)
  })
}
