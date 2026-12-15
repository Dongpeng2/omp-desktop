import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import type { safeStorage } from "electron"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { type Helper, startHelper } from "../protection/mutation"

const prefix = Buffer.from("OMPDRAFT\x02")
const legacy = Buffer.from("v10")
const maxWrapped = 1024
const lengthOffset = prefix.length + 2
export const draftHeaderLimit = lengthOffset + maxWrapped
const unavailable = () => new DesktopError("disconnected")

type Active = { header: Buffer; key: Buffer }

function headerOf(record: Buffer) {
  if (!record.subarray(0, prefix.length).equals(prefix) || record.length < lengthOffset)
    throw unavailable()
  const n = record.readUInt16BE(prefix.length)
  if (!n || n > maxWrapped || record.length < lengthOffset + n) throw unavailable()
  return record.subarray(0, lengthOffset + n)
}

function decode(value: string, limit: number) {
  const bytes = Buffer.from(value, "base64")
  if (!bytes.length || bytes.length > limit || bytes.toString("base64") !== value)
    throw unavailable()
  return bytes
}

// K1에는 편집 본문·경로를 보내지 않는다. 종료 성공까지 응답을 키로 사용하지 않는다.
async function openKey(helper: Helper, parentIdentity: string, header?: Buffer): Promise<Active> {
  const { child, verifyStarted } = startHelper(helper, parentIdentity)
  const done = Promise.withResolvers<number | null>()
  const limit = 1418 // KEY + 1024바이트 래핑 키와 32바이트 키의 base64 + LF
  const deadline = performance.now() + 5000
  let response = ""
  let failed = false
  function stop() {
    if (failed) return
    failed = true
    child.stdin.destroy()
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill()
  }
  const timeout = setTimeout(stop, 5000)
  child.once("close", done.resolve)
  child.on("error", stop)
  child.stdin.on("error", stop)
  child.stdout.on("error", stop)
  child.stderr.on("error", stop)
  child.stderr.on("data", stop)
  child.stdout.on("data", (bytes: Buffer) => {
    if (failed || response.length + bytes.length > limit || response.includes("\n")) return stop()
    response += bytes.toString("latin1")
    if (response.includes("\n")) child.stdin.end()
  })
  try {
    verifyStarted()
    child.stdin.write(
      header ? "K1 OPEN " + header.subarray(lengthOffset).toString("base64") + "\n" : "K1 NEW\n",
    )
  } catch {
    stop()
  }
  const code = await done.promise
  clearTimeout(timeout)
  if (
    failed ||
    code !== 0 ||
    performance.now() >= deadline ||
    !child.stdout.readableEnded ||
    !child.stderr.readableEnded ||
    !child.stdin.writableFinished
  )
    throw unavailable()
  const result = /^KEY (\S+) (\S+)\n$/.exec(response)
  if (!result || result[0] !== response || !result[1] || !result[2]) throw unavailable()
  const wrapped = decode(result[1], maxWrapped)
  if (header && !header.subarray(lengthOffset).equals(wrapped)) throw unavailable()
  const key = decode(result[2], 32)
  if (key.length !== 32) throw unavailable()
  const out = Buffer.allocUnsafe(lengthOffset + wrapped.length)
  prefix.copy(out)
  out.writeUInt16BE(wrapped.length, prefix.length)
  wrapped.copy(out, lengthOffset)
  return { key, header: out }
}

// 한 창에서는 문서 하나만 연다. 키 준비만 비동기이며 원장 트랜잭션의 재검사는 동기다.
export class DraftEncryption {
  private active?: Active
  private closed = false
  constructor(
    private readonly previous: Pick<typeof safeStorage, "isEncryptionAvailable" | "decryptString">,
    private readonly helper: () => Helper,
    private readonly directory: string,
  ) {}

  async prepare(bytes: Uint8Array | undefined, editing: boolean, check?: () => void) {
    const record = bytes && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
    const wrapped =
      record && !record.subarray(0, legacy.length).equals(legacy) ? headerOf(record) : undefined
    if (this.closed) throw unavailable()
    if (wrapped ? this.active?.header.equals(wrapped) : this.active || !editing) return
    let value: Active
    try {
      value = await openKey(this.helper(), inspectRoot(this.directory).identity, wrapped)
    } catch {
      // 첫 열기는 허용한다. 보호할 수 없는 입력은 편집기에 남고 사용자가 다시 시도한다.
      if (wrapped || this.closed || check) throw unavailable()
      return
    }
    try {
      if (this.closed) throw new DesktopError("stale")
      check?.()
    } catch (error) {
      value.key.fill(0)
      throw error
    }
    this.active?.key.fill(0)
    this.active = value
  }
  get ready() {
    return this.active !== undefined
  }
  close() {
    this.closed = true
    this.active?.key.fill(0)
    this.active = undefined
  }
  isEncryptionAvailable() {
    return !this.closed && (!!this.active || this.previous.isEncryptionAvailable())
  }
  encryptString(text: string) {
    if (!this.active) throw unavailable()
    const { key, header } = this.active
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(header)
    const body = cipher.update(text, "utf8")
    const end = cipher.final()
    return Buffer.concat([header, iv, cipher.getAuthTag(), body, end])
  }
  decryptString(bytes: Buffer) {
    if (this.closed) throw unavailable()
    if (bytes.subarray(0, legacy.length).equals(legacy)) {
      if (!this.previous.isEncryptionAvailable()) throw unavailable()
      return this.previous.decryptString(bytes)
    }
    const header = headerOf(bytes)
    if (!this.active?.header.equals(header) || bytes.length <= header.length + 28)
      throw unavailable()
    const pos = header.length
    const cipher = createDecipheriv("aes-256-gcm", this.active.key, bytes.subarray(pos, pos + 12))
    cipher.setAAD(header)
    cipher.setAuthTag(bytes.subarray(pos + 12, pos + 28))
    const text = cipher.update(bytes.subarray(pos + 28))
    cipher.final()
    return text.toString("utf8")
  }
}
