import { spawn } from "node:child_process"
import { once } from "node:events"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { DesktopError } from "../ipc"
import { directory } from "../protection/git-index"
import type { Helper } from "../protection/mutation"
import { snapshot } from "./staging-evidence"
import type { Pending } from "./staging-receipt"

export function commands(root: string, row: Pending, parentIdentity: string) {
  const chain: string[] = []
  for (let p = root; dirname(p) !== p; p = dirname(p)) chain.unshift(directory(p))
  const { approved, work, review, objects, fan, oid, backup } = row
  if (chain.at(-1) !== approved.rootIdentity) throw new DesktopError("stale")
  const location = [Buffer.from(root).toString("base64"), chain.join(","), row.admin]
  const blob = [objects, fan, oid, backup.length]
  return {
    object: ["O1", row.o1Token, ...location, ...blob].join(" "),
    index(size: number, receipt: Pending["work"]) {
      return [
        "I1O",
        approved.id,
        ...location,
        Buffer.from(review.path).toString("base64"),
        parentIdentity,
        work.identity,
        work.sha256,
        approved.originalIdentity,
        approved.originalSha256,
        approved.mtime,
        approved.candidateSha256,
        size,
        ...blob,
        receipt.identity,
        receipt.sha256,
        row.config.identity,
        row.config.sha256,
      ].join(" ")
    },
  }
}

// INDEX_PROBE는 격리 시험의 명시적인 빌드만 사용한다. 제품 도우미로 대체하지 않는다.
export async function send(
  base: string,
  probe: Helper,
  command: string,
  bytes: Buffer,
  check: () => void,
  bind?: (identity: string) => void,
) {
  if (
    probe.path !== join(base, "probe", "mutation.exe") ||
    snapshot(probe.path).sha256 !== probe.sha256
  )
    throw new DesktopError("denied")
  const child = spawn(probe.path, [], {
    cwd: base,
    windowsHide: true,
    timeout: 30_000,
    env: { SystemRoot: process.env.SystemRoot, TEMP: base, TMP: base, TMPDIR: base },
  })
  const closed = once(child, "close").catch(() => [null, "error"])
  const stop = () => child.kill()
  child.stdin.on("error", stop)
  child.stderr.on("data", stop)
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function take() {
    const { value, done } = await lines.next()
    if (done) throw new DesktopError("io")
    return value
  }
  try {
    check()
    child.stdin.write(`${command}\n`)
    const ready = await take()
    const identity = ready.slice(6)
    check()
    if (bind) {
      if (!ready.startsWith("READY ")) throw new DesktopError("conflict")
      bind(identity)
      child.stdin.write("DATA\n")
    } else if (ready !== "READY") throw new DesktopError("conflict")
    child.stdin.write(bytes)
    if (bind) {
      if ((await take()) !== "PREPARED") throw new DesktopError("conflict")
      check()
      child.stdin.write("GO\n")
    }
    const result = await take()
    if ((bind && result !== `PUBLISHED ${identity}`) || (await take()) !== "DONE")
      throw new DesktopError("io")
    child.stdin.end()
    const [code, signal] = await closed
    if (code !== 0 || signal || !(await lines.next()).done) throw new DesktopError("io")
    return result
  } finally {
    child.stdin.destroy()
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
  }
}
