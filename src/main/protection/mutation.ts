import { spawn } from "node:child_process"
import { hash } from "node:crypto"
import {
  closeSync,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { DesktopError } from "../ipc"
import { within } from "../paths"
import { type Entry, entry } from "./types"

export type Mutation = {
  kind: "write" | "clean" | "reattach"
  id: string
  root: string
  relativePath: string
  rootIdentity: string
  parentIdentity: string
  previous: Entry | null
  next: { sha256: string; bytes: Buffer } | null
}
export type Phase = "ready" | "prepared" | "detached" | "published"
export type Helper = { path: string; sha256: string }
const timeoutMs = 30_000

function checkLocation(path: string, targetParent: string) {
  if (
    !/^[A-Z]:\\/.test(path) ||
    basename(path) !== "mutation.exe" ||
    within(path.slice(0, 3), path.slice(3)) !== path
  )
    throw new DesktopError("denied")
  const folder = dirname(path)
  const parent = lstatSync(folder, { bigint: true })
  if (`${parent.dev}:${parent.ino}` === targetParent) throw new DesktopError("denied")
  const directory = opendirSync(folder, { bufferSize: 2 })
  try {
    if (directory.readSync()?.name !== "mutation.exe" || directory.readSync())
      throw new DesktopError("denied")
  } finally {
    directory.closeSync()
  }
}

function verify({ path, sha256 }: Helper, targetParent: string) {
  checkLocation(path, targetParent)
  const fd = openSync(path, "r")
  try {
    const file = fstatSync(fd, { bigint: true })
    if (
      !file.isFile() ||
      file.nlink !== 1n ||
      !file.ino ||
      file.size > 1024n * 1024n ||
      hash("sha256", readFileSync(fd)) !== sha256
    )
      throw new DesktopError("denied")
    function checkFile() {
      const actual = lstatSync(path, { bigint: true })
      if (actual.dev !== file.dev || actual.ino !== file.ino || actual.ctimeNs !== file.ctimeNs)
        throw new DesktopError("denied")
    }
    checkFile()
    return () => {
      checkLocation(path, targetParent)
      checkFile()
    }
  } finally {
    closeSync(fd)
  }
}

function volume(value: string) {
  if (typeof value !== "string") return
  const match = /^(0|[1-9]\d{0,9}):([1-9]\d{0,19})$/.exec(value)
  if (match?.[2] && Number(match[1]) <= 0xffffffff && BigInt(match[2]) <= 0xffffffffffffffffn)
    return match[1]
}

const reserved = /^\.omp-desktop-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(stage|held)$/i
const device = /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

function checkTarget({
  root,
  rootIdentity,
  parentIdentity,
  previous,
  relativePath,
  kind,
  id,
}: Mutation) {
  if (
    typeof root !== "string" ||
    typeof relativePath !== "string" ||
    !/^[A-Z]:\\./.test(root) ||
    root.length + relativePath.length >= 32767 ||
    !root.isWellFormed() ||
    !relativePath.isWellFormed() ||
    relativePath.startsWith("\ufeff")
  )
    throw new DesktopError("invalid")
  const parts = relativePath.split("/")
  if (kind === "clean") {
    const leaf = parts.pop()
    if (leaf !== `.omp-desktop-${id}.stage` && leaf !== `.omp-desktop-${id}.held`)
      throw new DesktopError("invalid")
  }
  for (const part of [...root.slice(3).split("\\"), ...parts]) {
    if (
      !part ||
      part.length > 255 ||
      /[\p{Cc}<>:"|?*\\/]|[. ]$|^\.git$/iu.test(part) ||
      device.test(part) ||
      reserved.test(part)
    )
      throw new DesktopError("invalid")
  }
  const target = join(root, relativePath)
  const parent = dirname(target)
  if (within(root.slice(0, 3), parent.slice(3)) !== parent) throw new DesktopError("denied")
  const rootStat = lstatSync(root, { bigint: true })
  const parentStat = root === parent ? rootStat : lstatSync(parent, { bigint: true })
  if (
    !parentStat.isDirectory() ||
    `${rootStat.dev}:${rootStat.ino}` !== rootIdentity ||
    `${parentStat.dev}:${parentStat.ino}` !== parentIdentity
  )
    throw new DesktopError("conflict")
  if (kind === "reattach" && lstatSync(target, { throwIfNoEntry: false }))
    throw new DesktopError("conflict")
  const path = kind === "reattach" ? join(parent, `.omp-desktop-${id}.held`) : target
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!file) {
    if (previous) throw new DesktopError("conflict")
    return
  }
  if (!file.isFile() || file.nlink !== 1n || realpathSync.native(path) !== path)
    throw new DesktopError("denied")
  if (`${file.dev}:${file.ino}` !== previous?.identity) throw new DesktopError("conflict")
}

function command(m: Mutation) {
  const { kind, id, root, relativePath, rootIdentity, parentIdentity, previous, next } = m
  const dev = volume(rootIdentity)
  if (
    (kind !== "clean" && kind !== "write" && kind !== "reattach") ||
    typeof id !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
    !dev ||
    volume(parentIdentity) !== dev ||
    (!previous && !next) ||
    (kind !== "write" && next !== null) ||
    (previous !== null &&
      (volume(previous.identity) !== dev ||
        !entry.shape.sha256.safeParse(previous.sha256).success)) ||
    (next !== null && (!Buffer.isBuffer(next.bytes) || hash("sha256", next.bytes) !== next.sha256))
  )
    throw new DesktopError("invalid")
  checkTarget(m)
  const line = [
    "M1",
    kind,
    id,
    Buffer.from(root).toString("base64"),
    Buffer.from(relativePath).toString("base64"),
    rootIdentity,
    parentIdentity,
    previous?.identity ?? "-",
    previous?.sha256 ?? "-",
    next?.sha256 ?? "-",
    next?.bytes.length ?? 0,
  ].join(" ")
  if (line.length > 180_000) throw new DesktopError("invalid")
  return `${line}\n`
}

export function startHelper(helper: Helper, parentIdentity: string, deadline?: number) {
  const drive = process.env.SystemDrive
  const windows = `${drive}\\Windows`
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !drive ||
    !/^[A-Z]:$/i.test(drive) ||
    process.env.SystemRoot?.toLowerCase() !== windows.toLowerCase()
  )
    throw new DesktopError("unsupported")
  const { path, sha256 } = helper
  const verifyStarted = verify({ path, sha256 }, parentIdentity)
  if (deadline !== undefined && performance.now() >= deadline) throw new DesktopError("timeout")
  const child = spawn(path, [], {
    cwd: dirname(path),
    stdio: "pipe",
    windowsHide: true,
    shell: false,
    detached: false,
    // Windows libuv는 생략한 필수 환경 변수를 부모에서 복원한다.
    env: {
      SystemRoot: windows,
      WINDIR: windows,
      SYSTEMDRIVE: drive,
      PATH: `${windows}\\System32`,
      HOMEDRIVE: "",
      HOMEPATH: "",
      LOGONSERVER: "",
      TEMP: "",
      USERDOMAIN: "",
      USERNAME: "",
      USERPROFILE: "",
      NODE_V8_COVERAGE: "",
    },
  })
  return { child, verifyStarted }
}

export async function mutate(
  helper: Helper,
  input: Mutation,
  advance: (step: Phase, identity?: string) => Promise<void>,
): Promise<void> {
  try {
    const request = command(input)
    const phases: Phase[] =
      input.kind === "write"
        ? ["ready", "prepared", "detached", "published"]
        : ["ready", "prepared"]
    const bytes = input.next?.bytes
    const digest = input.next?.sha256
    const previousId = input.previous?.identity
    const { rootIdentity, parentIdentity } = input
    const { child, verifyStarted } = startHelper(helper, parentIdentity)
    const closed = Promise.withResolvers<number | null>()
    let failure: DesktopError | undefined
    let line = ""
    let staged: string | undefined
    let index = 0
    let pending = false
    let done = false
    let reported: DesktopError | undefined
    const deadline = performance.now() + timeoutMs
    const timer = setTimeout(stop, timeoutMs)

    function stop(error?: unknown) {
      if (failure) return
      failure = new DesktopError(error instanceof DesktopError ? error.code : "io")
      child.stdin.destroy()
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill()
    }

    async function receive(reply: string) {
      const reason = /^ERROR (unsupported|denied|conflict|invalid|io)$/.exec(reply)?.[1]
      if (reason) {
        reported = new DesktopError(reason as DesktopError["code"])
        child.stdin.end()
        return
      }
      const phase = phases[index]
      if (!phase) {
        if (reply !== "DONE") return stop()
        done = true
        child.stdin.end()
        return
      }
      if (phase === "ready" && bytes) {
        staged = reply.slice("READY ".length)
        if (
          volume(staged) !== volume(rootIdentity) ||
          staged === previousId ||
          staged === rootIdentity ||
          staged === parentIdentity
        )
          return stop()
      }
      const filePhase = phase === "ready" || phase === "published"
      const expected = phase.toUpperCase() + (filePhase ? ` ${staged ?? "-"}` : "")
      if (reply !== expected) return stop()
      pending = true
      await advance(phase, filePhase ? staged : undefined)
      if (failure) return
      // 진행 허가 중 바뀐 본문은 거절하고, 비동기 파이프가 읽는 동안은 검증한 바이트만 소유한다.
      const body = phase === "ready" && bytes ? Buffer.from(bytes) : undefined
      if (body && hash("sha256", body) !== digest) throw new DesktopError("conflict")
      if (performance.now() >= deadline) return stop()
      pending = false
      index++
      child.stdin.write(phase === "ready" ? "DATA\n" : "GO\n")
      if (body?.length) child.stdin.write(body)
    }

    child.on("error", stop)
    child.stdin.on("error", stop)
    child.stdout.on("error", stop)
    child.stderr.on("error", stop)
    child.stderr.on("data", stop)
    child.stdout.on("data", (chunk: Buffer) => {
      // 최장 응답: PUBLISHED + 공백 + uint32:uint64 + LF. 각 장벽마다 한 줄만 받는다.
      if (
        pending ||
        done ||
        reported ||
        line.length + chunk.length > 42 ||
        performance.now() >= deadline
      )
        return stop()
      if (failure) return
      line += chunk.toString("latin1")
      const end = line.indexOf("\n")
      if (end === -1) return
      if (end !== line.length - 1) return stop()
      void receive(line.slice(0, end)).catch(stop)
      line = ""
    })
    child.stdout.on("end", () => {
      if (!done && !reported) stop()
    })
    child.once("close", closed.resolve)
    try {
      // 실행 경로가 검사 이후 바뀌었다면 경로나 본문을 넘기지 않는다.
      verifyStarted()
      child.stdin.write(request)
    } catch (error) {
      stop(error)
    }
    const code = await closed.promise
    clearTimeout(timer)
    if (failure) throw failure
    if (!child.stdout.readableEnded || !child.stderr.readableEnded || !child.stdin.writableFinished)
      throw new DesktopError("io")
    if (reported && code === 1) throw reported
    if (code !== 0 || !done) throw new DesktopError("io")
  } catch (error) {
    throw error instanceof DesktopError ? error : new DesktopError("io")
  }
}
