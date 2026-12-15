import { constants, createHash, createVerify } from "node:crypto"
import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import { basename, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { binaryTarget } from "../../shared/updates"
import { DesktopError } from "../ipc"

export type Owner = { path: string; own: string; local: string; pid: number }
export type Delivery = { scope: string; testRoot: string | null; inventory: string }

function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new DesktopError("denied")
}

function verify(path: string, key: string, line: string, digest: string) {
  const file = openSync(path, "r")
  try {
    const stat = fstatSync(file)
    const signed = stat.size - 384
    const start = signed - 4 - line.length
    requireMatch(stat.isFile() && stat.nlink === 1 && start > 0 && stat.size <= 1024 ** 3)
    const trailer = Buffer.allocUnsafe(stat.size - start)
    requireMatch(readSync(file, trailer, 0, trailer.length, start) === trailer.length)
    requireMatch(
      trailer.readUInt32LE(line.length) === line.length &&
        trailer.toString("latin1", 0, line.length) === line,
    )
    const sha = createHash("sha256")
    const signature = createVerify("sha256")
    const buffer = Buffer.allocUnsafe(Math.min(start, 256 * 1024))
    for (let offset = 0; offset < start; ) {
      const count = readSync(file, buffer, 0, Math.min(buffer.length, start - offset), offset)
      requireMatch(count > 0)
      const bytes = buffer.subarray(0, count)
      sha.update(bytes)
      signature.update(bytes)
      offset += count
    }
    requireMatch(sha.update(trailer).digest("hex") === digest)
    requireMatch(
      signature
        .update(trailer.subarray(0, line.length + 4))
        .verify(
          { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
          trailer.subarray(line.length + 4),
        ),
    )
  } finally {
    closeSync(file)
  }
}

export function authorizeBoot({
  owner,
  delivery,
  version,
  profile,
  line,
}: {
  owner: Owner
  delivery: Delivery
  version: string
  profile: string
  line: string
}) {
  const { scope, testRoot } = delivery
  requireMatch(
    testRoot === null ? scope === "OMPDesktop" : /^OMPDesktop-Test-[0-9a-f]{32}$/.test(scope),
  )
  const fields = line.split(" ")
  requireMatch(fields.length === 9)
  const [op, token, pid, mode, format, inventory, sha, current, prior] = fields
  const target = binaryTarget.parse(format)
  const id = /^[0-9a-f]{32}$/
  const hash = /^[0-9a-f]{64}$/
  requireMatch(op === "BOOT" && pid === String(owner.pid) && token && id.test(token))
  requireMatch(mode === "check" || mode === "live" || mode === "recovered")
  requireMatch(inventory && hash.test(inventory) && sha && hash.test(sha))
  requireMatch(
    current &&
      id.test(current) &&
      prior &&
      (mode === "check" ? id.test(prior) && prior !== current : prior === "-"),
  )
  const root = join(testRoot ?? owner.local, scope, target)
  requireMatch(
    profile === (mode === "check" ? join(root, "probes", current) : join(root, "profile")),
  )
  requireMatch(owner.own === join(root, "runtime", `${version}-${inventory}`, "OMP Desktop.exe"))
  requireMatch(basename(owner.path) === `OMP-Desktop-${version}-${target}-x64.exe`)
  verify(
    owner.path,
    delivery.inventory,
    `\nOMP-LAUNCHER-1 ${scope} ${target} ${version} ${inventory}\n`,
    sha,
  )
  return {
    mode,
    target,
    token,
    root,
    data: join(root, "data", current),
    source: prior === "-" ? undefined : join(root, "data", prior),
  }
}

export function idle(db: DatabaseSync) {
  return (
    !db.isTransaction &&
    !db
      .prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM runs WHERE endedAt IS NULL OR state NOT IN ('completed','aborted','error','unknown')) OR
    EXISTS (SELECT 1 FROM recovery WHERE kind!='composer' OR itemKey!='input') OR
    EXISTS (SELECT 1 FROM requests WHERE reason IS NULL OR reason NOT IN ('removed','returned','rejected')) OR
    EXISTS (SELECT 1 FROM worktreeIntents) OR
    EXISTS (SELECT 1 FROM mutations WHERE state NOT IN ('completed','cancelled')) OR
    EXISTS (SELECT 1 FROM terminalLeases) OR
    EXISTS (SELECT 1 FROM editorDrafts) OR
    EXISTS (SELECT 1 FROM restores WHERE state NOT IN ('completed','cancelled')) OR
    EXISTS (SELECT 1 FROM checkpoints WHERE state NOT IN ('completed','interrupted','cancelled'))`)
      .get()
  )
}

export function checkFree(binary: number, data: number, available: number) {
  // Download + held launcher, the signed image limit, data snapshot, WAL and SQLite backup.
  const required = binary * 2 + 1024 ** 3 + data * 3 + 64 * 1024 ** 2
  if (!Number.isSafeInteger(required) || available < required) throw new DesktopError("io")
  return required
}
