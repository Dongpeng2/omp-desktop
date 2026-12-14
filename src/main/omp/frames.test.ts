import { expect, test, vi } from "vitest"
import { type Frame, Frames } from "./frames"

const segment = 256 * 1024

function chunks(bytes: Buffer) {
  const count = Math.ceil(bytes.length / segment)
  return Array.from({ length: count }, (_, index) => ({
    type: "rpc_chunk",
    chunkId: "첫번째",
    index,
    count,
    byteLength: bytes.length,
    data: bytes.subarray(index * segment, (index + 1) * segment).toString("base64"),
  }))
}

function line(frame: unknown) {
  return Buffer.from(`${JSON.stringify(frame)}\n`)
}

test("R02-AC1 · R04 한글 바이트가 청크와 파이프 양쪽에서 갈려도 모든 이벤트를 한 번씩 순서대로 전달한다", () => {
  const before = { type: "message_start", text: "시작" }
  const update = { type: "message_update", text: "한글".repeat(190000) }
  const after = { type: "message_end" }
  const input = Buffer.concat([
    line(before),
    ...chunks(Buffer.from(JSON.stringify(update))).map(line),
    line(after),
  ])
  const received: Frame[] = []
  const decoder = new Frames(
    (frame) => received.push(frame),
    () => expect.fail(),
    1000,
  )
  decoder.protocol = 2
  const split = input.indexOf("시작") + 1
  decoder.push(input.subarray(0, split))
  decoder.push(input.subarray(split, input.length - 1))
  expect(received).toEqual([before, update])
  decoder.push(input.subarray(-1))
  decoder.end()
  expect(received).toEqual([before, update, after])
})

const physical = 1024 * 1024
const first = {
  type: "rpc_chunk",
  chunkId: "단일",
  count: 5,
  byteLength: physical + 1,
  index: 0,
  data: Buffer.alloc(segment).toString("base64"),
}

function rejects(...parts: Buffer[]) {
  const seen: Frame[] = []
  const decoder = new Frames(
    (frame) => seen.push(frame),
    () => expect.fail(),
    1000,
  )
  decoder.protocol = 2
  expect(() => {
    try {
      for (const part of parts) decoder.push(part)
    } finally {
      decoder.end()
    }
  }).toThrow()
  expect(seen).toEqual([])
}

test("R02-AC4 비정상 UTF-8, JSON, 이벤트 누락 또는 도중 EOF를 정상 이벤트로 보지 않는다", () => {
  rejects(Buffer.from('{"type":"a","text":"'), Buffer.from([0xff]), Buffer.from('"}\n'))
  rejects(Buffer.from('{"type":false}\n'))
  rejects(Buffer.from('["message"]\n'))
  rejects(Buffer.from('{"type":"event"}'))
  rejects(Buffer.from('{"type":"event",}\n'))
  rejects(line({ type: "rpc_frame_error", error: "overflow" }))
  rejects(line(first))
})

test("R02-AC4 물리 한도는 개행을 포함한 UTF-8 바이트 기준이다", () => {
  const frame = { type: "update", value: "한".repeat(Math.floor(physical / 3) - 16) }
  const atLimit = Buffer.concat([Buffer.alloc(physical - line(frame).length, 32), line(frame)])
  const seen: Frame[] = []
  const decoder = new Frames(
    (frame) => seen.push(frame),
    () => expect.fail(),
    1000,
  )
  decoder.push(atLimit.subarray(0, -1))
  decoder.push(atLimit.subarray(-1))
  decoder.end()
  expect(seen).toEqual([frame])
  rejects(Buffer.from(" "), atLimit)
  rejects(Buffer.alloc(physical, 32))
})

test("R02-AC4 손상된 청크 메타데이터·순서·크기·내용은 다음 프레임 전에 차단한다", () => {
  const next = { ...first, index: 1 }
  const seen: Frame[] = []
  const complete = line({ type: "message_end" })
  for (const bad of [
    { index: 2 },
    { index: 0 },
    { chunkId: "다른" },
    { byteLength: first.byteLength + 1 },
    { count: 6 },
    { type: "message_update" },
  ])
    rejects(line(first), line({ ...next, ...bad }), complete)
  for (const bad of [
    { index: 1 },
    { index: 0.5 },
    { chunkId: "" },
    { chunkId: "x".repeat(129) },
    { byteLength: physical - 1 },
    { byteLength: 64 * physical + 1 },
    { count: 257 },
    { count: 1 },
    { count: 4.5 },
    { data: "AZ==" },
    { data: "" },
    { data: "*" },
    { data: Buffer.alloc(segment + 1).toString("base64") },
  ]) {
    const decoder = new Frames(
      (frame) => seen.push(frame),
      () => expect.fail(),
      1000,
    )
    decoder.protocol = 2
    expect(() => decoder.push(line({ ...first, ...bad }))).toThrow()
  }
  const decoder = new Frames(
    (frame) => seen.push(frame),
    () => expect.fail(),
    1000,
  )
  expect(() => decoder.push(line(first))).toThrow()
  expect(seen).toEqual([])
})

test("R02-AC4 재조립 길이·UTF-8·중첩 청크를 검증한다", () => {
  const bytes = Buffer.from(JSON.stringify({ type: "message_end", text: "a".repeat(physical) }))
  for (const delta of [-1, 1])
    rejects(...chunks(bytes).map((part) => line({ ...part, byteLength: bytes.length + delta })))
  bytes[segment] = 0x80
  rejects(...chunks(bytes).map(line))
  rejects(
    ...chunks(Buffer.from(JSON.stringify({ type: "rpc_chunk", text: "x".repeat(physical) }))).map(
      line,
    ),
  )
})

test("R02-AC4 한 프레임의 시간 상한은 추가 바이트가 와도 늘어나지 않는다", () => {
  vi.useFakeTimers()
  try {
    let expired = false
    const decoder = new Frames(
      () => expect.fail(),
      () => {
        expired = true
      },
      100,
    )
    decoder.protocol = 2
    const start = line(first)
    decoder.push(start.subarray(0, 1))
    vi.advanceTimersByTime(60)
    decoder.push(start.subarray(1))
    expect(expired).toBe(false)
    vi.advanceTimersByTime(40)
    expect(expired).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})
