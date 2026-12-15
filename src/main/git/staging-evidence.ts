import { createHash, hash } from "node:crypto"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { inflateSync } from "node:zlib"
import { DesktopError } from "../ipc"
import { directory, file, read, verifyCandidate } from "../protection/git-index"
import type { Objects } from "../protection/objects"
import { gitCommand, run } from "./command"
import { decodeRawIndex } from "./flags"
import type { Pending } from "./staging-receipt"

const limit = 1024 * 1024

export function snapshot(path: string, max = limit) {
  const stat = file(path)
  if (stat.size > max) throw new DesktopError("unsupported")
  const bytes = read(path, stat)
  return {
    bytes,
    identity: `${stat.dev}:${stat.ino}`,
    mtime: String(stat.mtimeNs / 100n + 116444736000000000n),
    sha256: hash("sha256", bytes),
  }
}

export async function readBackup(objects: Objects, row: Pending) {
  const { approved, backup, format, oid, review } = row
  async function load(address: string) {
    if (file(join(objects.directory, address)).size > limit) throw new DesktopError("unsupported")
    return objects.get(address)
  }
  const desired = await load(backup.sha256)
  const actual = createHash(format).update(`blob ${desired.length}\0`).update(desired).digest("hex")
  if (desired.length !== backup.length || actual !== oid) throw new DesktopError("conflict")
  const original = await load(approved.originalSha256)
  const next = await load(approved.candidateSha256)
  const selected = decodeRawIndex(next, format).entries.find((e) => e.relativePath === review.path)
  if (!selected || selected.oid !== oid) throw new DesktopError("conflict")
  verifyCandidate(original, next, format, review.path, selected)
  return { original, next, desired }
}

// 사본의 수명은 격리 시험 폴더와 같다. 저장소 설정·참조·외부 객체 경로는 복사하지 않는다.
export async function verifyCopy(
  base: string,
  git: string,
  common: string,
  row: Pending,
  index: Buffer,
  desired: Buffer,
) {
  const { format, review } = row
  const { entries } = decodeRawIndex(index, format)
  const selected = entries.find((entry) => entry.relativePath === review.path)
  const copy = mkdtempSync(join(base, "copy-"))
  const admin = join(copy, ".git")
  mkdirSync(join(admin, "refs"), { recursive: true })
  mkdirSync(join(admin, "objects"))
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n", { flag: "wx" })
  writeFileSync(
    join(admin, "config"),
    `[core]\nrepositoryformatversion=1\n[extensions]\nobjectformat=${format}\n`,
    { flag: "wx" },
  )
  writeFileSync(join(admin, "index"), index, { flag: "wx" })
  let content: Buffer | undefined
  if (selected) {
    const { oid } = selected
    const fan = join(common, "objects", oid.slice(0, 2))
    directory(fan)
    const compressed = snapshot(join(fan, oid.slice(2)), limit + 65536).bytes
    const raw = inflateSync(compressed, {
      maxOutputLength: limit + 32,
      rejectGarbageAfterEnd: true,
    })
    const start = raw.indexOf(0) + 1
    content = raw.subarray(start)
    if (
      !raw.subarray(0, start).equals(Buffer.from(`blob ${content.length}\0`)) ||
      hash(format, raw) !== oid ||
      (oid === row.oid && !content.equals(desired))
    )
      throw new DesktopError("conflict")
    const target = join(admin, "objects", oid.slice(0, 2), oid.slice(2))
    mkdirSync(dirname(target))
    writeFileSync(target, compressed, { flag: "wx" })
  }
  // MinGit 2.55.0.windows.3 직접 실행본만 허용한다.
  const exe = file(git)
  if (
    exe.size !== 4383048n ||
    hash("sha256", read(git, exe)) !==
      "1a0043555d254618f2d56c936c3d9a1fbfb878bc878416a133c346bc7835eda9"
  )
    throw new DesktopError("unsupported")
  const { args, options } = gitCommand(copy)
  args.push("--no-replace-objects", `--git-dir=${admin}`, `--work-tree=${copy}`)
  const env = { ...options.env, HOME: copy, USERPROFILE: copy, XDG_CONFIG_HOME: copy }
  const command = { executable: git, args, options: { ...options, env } }
  const listing = await run(command, ["ls-files", "-s", "-v", "-z"])
  const expected = entries.map(({ assume, skip, mode, oid, relativePath }) => {
    const flag = skip ? "S" : "H"
    return `${assume ? flag.toLowerCase() : flag} ${mode} ${oid} 0\t${relativePath}\0`
  })
  if (
    listing.toString() !== expected.join("") ||
    (selected &&
      content &&
      !(await run(command, ["cat-file", "blob", selected.oid])).equals(content))
  )
    throw new DesktopError("conflict")
}
