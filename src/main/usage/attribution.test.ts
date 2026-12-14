import { hash } from "node:crypto"
import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { attributable } from "./attribution"
import { measure } from "./entry"
import type { Scan } from "./measurement"

function reply(
  id: string,
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
  stopReason = "stop",
) {
  const row = {
    type: "message",
    id,
    timestamp: "2026-12-14T06:51:31.531Z",
    message: {
      role: "assistant",
      responseId: "shared",
      content: "pong",
      stopReason,
      usage: { input, output, cacheRead, cacheWrite },
    },
  }
  const rowHash = hash("sha256", `${JSON.stringify(row)}\n`)
  return { identity: hash("sha256", id), rowHash, measurement: measure(row, rowHash) }
}

const start = { identity: "start", rowHash: "start-row", activation: true } as const
const a = reply("A", 100, 17, 9, 2)
const b = reply("B", 212, 23)
const copied = [
  start,
  a,
  b,
  reply("C", 440, 25, 10, 0, "aborted"),
  reply("D", 416, 45, 0, 0, "error"),
  reply("E", 212, 23),
  reply("Z", 0, 0),
  reply("0", 0, 0),
]
const activation = { identity: "fork", rowHash: "fork-row", activation: true } as const
const f = reply("F", 100, 17, 9, 2)
const parent = {
  ompSessionId: "01a27352-1f4b-7245-8276-3584ef03447e",
  source: { entries: copied, cursor: { offset: 9613, hash: "parent" } },
}
function fork(entries: Scan["entries"]): Scan {
  return { entries, parentSession: parent.ompSessionId, cursor: { offset: 11365, hash: "child" } }
}

test("R07-AC2 미선택 가지까지 복제된 15건 중 중단·오류·같은 응답의 새 호출을 포함해 8건만 센다", () => {
  const root = attributable(parent.source)
  const child = attributable(fork([...copied, activation, f]), parent)
  expect(root.map((row) => row.outcome)).toEqual([
    "completed",
    "completed",
    "aborted",
    "error",
    "completed",
    "completed",
    "completed",
  ])
  expect(child).toEqual([f.measurement])
  const total = [...root, ...child].reduce(
    (sum, row) =>
      sum + (row.input ?? 0) + (row.output ?? 0) + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0),
    0,
  )
  expect(total).toBe(1662)
})

test("R07-AC2 부모 ID, 비어 있지 않은 복제 구간, 바로 다음의 사용량 없는 활성화 행이 모두 필요하다", () => {
  const child = fork([...copied, activation, f])
  const conflict = new DesktopError("conflict")
  expect(() => attributable(child)).toThrow(conflict)
  expect(() => attributable(child, { ...parent, ompSessionId: "other" })).toThrow(conflict)
  for (const entries of [
    [activation, f],
    [...copied],
    [...copied, f],
    [...copied, { identity: "exit", rowHash: "exit-row" }, activation, f],
    [...copied, { ...f, activation: true as const }],
  ]) {
    expect(() => attributable(fork(entries), parent)).toThrow(conflict)
  }
})

test("R07-AC2 분기 후 부모가 더 길어져도 복제 구간의 변조·누락·중복·재진입을 허용하지 않는다", () => {
  const child = fork([start, a, activation, f])
  Object.freeze(child.entries)
  expect(attributable(child, parent)).toEqual([f.measurement])
  for (const entries of [
    [start, { ...a, rowHash: "changed" }, activation, f],
    [start, { ...a, identity: "different" }, activation, f],
    [start, b, activation, f],
    [start, a, a, activation, f],
    [start, a, { ...activation, identity: b.identity }, f],
    [start, a, activation, f, b],
    [start, a, activation, f, reply("B", 99, 23)],
    [start, a, activation, f, reply("A", 100, 99)],
  ]) {
    expect(() => attributable(fork(entries), parent)).toThrow(new DesktopError("conflict"))
  }
})
