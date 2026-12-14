export type Frame = { type: string; [key: string]: unknown }

export const maxFrameBytes = 1024 * 1024
export const maxReassembledFrameBytes = 64 * maxFrameBytes
const segmentBytes = 256 * 1024
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function parse(bytes: Buffer): Frame {
  const frame = JSON.parse(utf8.decode(bytes))
  if (typeof frame?.type !== "string" || !frame.type || frame.type === "rpc_frame_error")
    throw new Error("invalid frame")
  return frame
}

export class Frames {
  protocol: 1 | 2 = 1
  private tail?: Buffer
  private used = 0
  private timer?: NodeJS.Timeout
  private pending?: { chunkId: string; count: number; next: number; bytes: Buffer; offset: number }

  constructor(
    private readonly emit: (frame: Frame) => void,
    private readonly expire: () => void,
    private readonly timeoutMs: number,
  ) {}

  push(bytes: Buffer) {
    for (let start = 0; start < bytes.length; ) {
      const lf = bytes.indexOf(10, start)
      const stop = lf < 0 ? bytes.length : lf
      if (this.used + stop - start >= maxFrameBytes) throw new Error("oversize frame")
      if (lf < 0 || this.used) {
        this.tail ??= Buffer.allocUnsafe(maxFrameBytes)
        this.used += bytes.copy(this.tail, this.used, start, stop)
        if (lf < 0) {
          this.timer ??= setTimeout(this.expire, this.timeoutMs)
          return
        }
      }
      const line =
        this.tail && this.used ? this.tail.subarray(0, this.used) : bytes.subarray(start, stop)
      this.used = 0
      const frame = this.assemble(parse(line))
      if (frame) {
        clearTimeout(this.timer)
        this.timer = undefined
        this.emit(frame)
      } else {
        this.timer ??= setTimeout(this.expire, this.timeoutMs)
      }
      start = stop + 1
    }
  }

  private assemble(frame: Frame) {
    if (frame.type !== "rpc_chunk") {
      if (this.pending) throw new Error("interrupted chunks")
      return frame
    }

    const { chunkId, count, byteLength, index, data } = frame
    if (
      this.protocol !== 2 ||
      typeof chunkId !== "string" ||
      !chunkId ||
      chunkId.length > 128 ||
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 2 ||
      count > maxReassembledFrameBytes / segmentBytes ||
      typeof byteLength !== "number" ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < maxFrameBytes ||
      byteLength > count * segmentBytes ||
      index !== (this.pending?.next ?? 0) ||
      typeof data !== "string" ||
      !data ||
      data.length > Math.ceil(segmentBytes / 3) * 4
    )
      throw new Error("invalid chunk")

    this.pending ??= { chunkId, count, next: 0, bytes: Buffer.allocUnsafe(byteLength), offset: 0 }
    const pending = this.pending
    if (
      pending.chunkId !== chunkId ||
      pending.count !== count ||
      pending.bytes.length !== byteLength
    )
      throw new Error("mismatched chunks")

    // 한글 등 멀티바이트 문자는 조각 경계에서 갈릴 수 있다.
    const n = pending.bytes.write(data, pending.offset, segmentBytes, "base64")
    if (pending.bytes.toString("base64", pending.offset, pending.offset + n) !== data)
      throw new Error("invalid base64")
    pending.offset += n
    pending.next++
    if (pending.next < count) return
    if (pending.offset !== byteLength) throw new Error("invalid chunk length")

    this.pending = undefined
    const result = parse(pending.bytes)
    if (result.type === "rpc_chunk") throw new Error("nested chunks")
    return result
  }

  end() {
    clearTimeout(this.timer)
    const incomplete = this.used || this.pending
    this.tail = undefined
    this.pending = undefined
    this.used = 0
    if (incomplete) throw new Error("incomplete frame")
  }
}
