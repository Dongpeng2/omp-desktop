import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"

export type Helper = { path: string; sha256: string }
export type Proof = {
  utilityPid: number
  utilityTime: string
  utilityImage: string
  helperPid: number
  helperTime: string
  helperImage: string
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("터미널 소유를 확인하지 못했습니다.")
}

function checkKey(key: string) {
  requireValid(typeof key === "string" && /^[a-f0-9]{64}$/.test(key))
}

export function marker(key: string) {
  checkKey(key)
  return `--omp-terminal-ready=${createHash("sha256").update(key).digest("hex")}`
}

function image(path: string, helper = false) {
  const info = lstatSync(path, { bigint: true })
  requireValid(info.isFile() && info.ino > 0n)
  if (helper) requireValid(info.nlink === 1n && info.size <= 1024n * 1024n)
  return `${info.dev}:${info.ino}`
}

function verified({ path, sha256 }: Helper) {
  requireValid(process.platform === "win32" && process.arch === "x64")
  const root = realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot")
  const cwd = join(root, "System32")
  requireValid(
    /^[a-z]:\\/i.test(path) &&
      basename(path) === "terminal-job.exe" &&
      realpathSync.native(path) === path &&
      readdirSync(dirname(path)).length === 1,
  )
  const helperImage = image(path, true)
  requireValid(createHash("sha256").update(readFileSync(path)).digest("hex") === sha256)
  const options = { cwd, env: { SystemRoot: root, WINDIR: root, PATH: cwd }, windowsHide: true }
  return { path, options, helperImage }
}

function pid(value: number) {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff
}

function positiveUint64(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    /^[1-9]\d{0,19}$/.test(value) &&
    BigInt(value) <= 0xffffffffffffffffn
  )
}

function validImage(value: string) {
  const fields = typeof value === "string" && /^(0|[1-9]\d{0,9}):(\d{1,20})$/.exec(value)
  return fields && Number(fields[1]) <= 0xffffffff && positiveUint64(fields[2])
}

function validProof(proof: Proof) {
  const { utilityPid, utilityTime, utilityImage, helperPid, helperTime, helperImage } = proof
  return (
    pid(utilityPid) &&
    pid(helperPid) &&
    utilityPid !== helperPid &&
    positiveUint64(utilityTime) &&
    positiveUint64(helperTime) &&
    BigInt(utilityTime) <= BigInt(helperTime) &&
    validImage(utilityImage) &&
    validImage(helperImage) &&
    utilityImage !== helperImage
  )
}

export async function released(
  helper: Helper,
  key: string,
  proof?: Proof,
  cleared?: boolean,
): Promise<boolean> {
  try {
    checkKey(key)
    let pairs = "0 0 0 0"
    if (proof !== undefined) {
      // Portable의 이전 실행 파일은 현재 설치와 달라도 된다. 관찰에는 PID와 시각만 사용한다.
      requireValid(validProof(proof))
      const { utilityPid, utilityTime, helperPid, helperTime } = proof
      pairs = `${utilityPid} ${utilityTime} ${helperPid} ${helperTime}`
    }
    const { path, options } = verified(helper)
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const probe = execFile(
      path,
      [],
      { ...options, timeout: 5000, maxBuffer: 160 },
      (error, stdout, stderr) => {
        if (
          process.env.OMP_TERMINAL_OBSERVATION === "1" &&
          (error || stderr || stdout !== "EMPTY\n")
        ) {
          const phase = cleared === undefined ? "recheck" : cleared ? "closed" : "incomplete"
          const state =
            stdout === "HELD\n" && /^LEASE \d+ (?:-|\d+) [01] [01]\r?\n$/.test(stderr)
              ? stderr.trim().slice(6)
              : "error"
          console.log("LEASE " + phase + " " + state)
        }
        resolve(!error && !stderr && stdout === "EMPTY\n")
      },
    )
    probe.stdin?.on("error", () => resolve(false)).end(`OBSERVE ${key} ${pairs}\n`)
    return promise
  } catch {
    // 도우미 검증·실행 실패는 소멸 증거가 아니다.
    return false
  }
}

export async function bind(helper: Helper, key: string, utilityPid: number) {
  checkKey(key)
  requireValid(pid(utilityPid) && utilityPid !== process.pid)
  const utilityImage = image(process.execPath)
  const { path, options, helperImage } = verified(helper)
  const child = spawn(path, [], options)
  const ready = Promise.withResolvers<Proof | undefined>()
  const done = Promise.withResolvers<boolean>()
  let bound = false
  let empty = false
  let closing = false
  let failed = false
  let buffer = ""
  let timer = setTimeout(fail, 5000)

  function fail() {
    if (failed) return
    failed = true
    if (process.env.OMP_TERMINAL_OBSERVATION === "1") console.log("LEASE bind-error")
    clearTimeout(timer)
    ready.resolve(undefined)
    done.resolve(false)
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }

  function close() {
    if (!closing && !empty && !failed && child.exitCode === null) {
      closing = true
      if (!buffer) timer = setTimeout(fail, 5000)
      child.stdin.end("CLOSE\n")
    }
    return done.promise
  }

  function response(data: string) {
    if (failed || empty || buffer.length + data.length > 160) return fail()
    if (bound) {
      if (!closing && !buffer) timer = setTimeout(fail, 5000)
      buffer += data
      if (!"EMPTY\n".startsWith(buffer)) return fail()
      empty = buffer === "EMPTY\n"
      return
    }
    buffer += data
    if (!buffer.includes("\n")) return
    const fields = /^BOUND ([1-9]\d{0,19}) ([1-9]\d{0,19}) (\d+:\d+) (\d+:\d+)\n$/.exec(buffer)
    if (!fields || fields[3] !== helperImage || fields[4] !== utilityImage) return fail()
    const [, helperTime, utilityTime] = fields
    const helperPid = child.pid
    if (!helperTime || !utilityTime || !helperPid) return fail()
    const proof = { utilityPid, utilityTime, utilityImage, helperPid, helperTime, helperImage }
    if (!validProof(proof) || child.exitCode !== null || child.signalCode !== null) return fail()
    clearTimeout(timer)
    buffer = ""
    bound = true
    ready.resolve(proof)
  }

  child.on("error", fail)
  child.stdin.on("error", fail)
  child.stderr.on("error", fail).on("data", fail)
  child.stdout.on("error", fail).setEncoding("latin1").on("data", response)
  child.stdout.once("end", () => {
    if (!empty) fail()
  })
  child.once("close", (code) => {
    clearTimeout(timer)
    ready.resolve(undefined)
    done.resolve(empty && code === 0)
  })
  child.stdin.write(`BIND ${key} ${process.pid} ${utilityPid}\n`)
  const proof = await ready.promise
  requireValid(proof)
  return { proof, ended: done.promise, close }
}
