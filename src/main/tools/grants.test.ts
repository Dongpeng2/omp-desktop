import { assert, expect, test } from "vitest"
import { DesktopError } from "../ipc"
import type { Started } from "./approval"
import { Grants } from "./grants"

const first = { toolCallId: "C1", toolName: "desk_read", args: { path: "가.txt" } }
const second = { ...first, toolCallId: "C2", args: { path: "나.txt" } }

function select(id: string, call: Started) {
  return {
    type: "extension_ui_request",
    id,
    method: "select",
    title: `Allow tool: ${call.toolName}\nArguments:\n${JSON.stringify(call.args, null, 2)}`,
    options: ["Approve", `Approve ${call.toolName} for this session`, "Deny"],
    approval: true,
  }
}

function frame(id: string, { toolCallId, toolName, args }: Started) {
  return { type: "host_tool_call", id, toolCallId, toolName, arguments: args }
}

test.each(["always-ask", "always-ask-cached", "write"] as const)(
  "R05-AC2 %s는 먼저 허용한 두 번째 호출만 한 번 열고 첫 번째 거절은 유지한다",
  (mode) => {
    const grants = new Grants(mode, "implement")
    expect(grants.start(first)).toBeUndefined()
    expect(grants.start(second)).toBeUndefined()
    expect(grants.request(select("U1", first))).toEqual(first)
    expect(grants.request(select("U2", second))).toEqual(second)
    grants.decide("U2", true)
    expect(grants.host(frame("H2", second))).toEqual({
      id: "H2",
      toolCallId: "C2",
      input: { toolName: "desk_read", args: { path: "나.txt" } },
    })
    grants.decide("U1", false)
    expect(() => grants.host(frame("H1", first))).toThrow(DesktopError)
    expect(() => grants.decide("U1", true)).toThrow(DesktopError)
    expect(() => grants.request(select("U3", first))).toThrow(DesktopError)
    expect(() => grants.host(frame("H3", second))).toThrow(DesktopError)
  },
)

test("R05-AC4 yolo는 먼저 온 호스트와 시작을 호출별로 짝지어 두 번째 프레임에서만 연다", () => {
  const grants = new Grants("yolo", "implement")
  expect(grants.host(frame("H1", first))).toBeUndefined()
  expect(grants.start(second)).toBeUndefined()
  expect(grants.host(frame("H2", second))).toEqual({
    id: "H2",
    toolCallId: "C2",
    input: { toolName: "desk_read", args: second.args },
  })
  expect(grants.start(first)).toEqual({
    id: "H1",
    toolCallId: "C1",
    input: { toolName: "desk_read", args: first.args },
  })
  expect(() => grants.start(first)).toThrow(DesktopError)
  expect(() => grants.host(frame("H3", first))).toThrow(DesktopError)
  expect(() => grants.request(select("U1", first))).toThrow(DesktopError)
})

test.each(["always-ask", "always-ask-cached", "write", "yolo"] as const)(
  "R05-AC2 %s에서도 실제 승인을 묻는 동안 먼저 거절된 호스트 요청은 사후 승인으로 재사용할 수 없다",
  (mode) => {
    const grants = new Grants(mode, "implement")
    const early = frame("H1", first)
    grants.start(first)
    grants.request(select("U1", first))
    expect(() => grants.host(early)).toThrow(DesktopError)
    grants.decide("U1", true)
    expect(() => grants.host(early)).toThrow(DesktopError)
  },
)

test("R05-AC4 겹치는 제목은 요청 순서나 이미 대기 중인 질문을 빼서 구별하지 않는다", () => {
  const change = {
    toolName: "desk_change",
    toolCallId: "C1",
    args: { path: "가.txt", text: "가   나", before: null },
  }
  const sameTitle = { ...change, toolCallId: "C2", args: { ...change.args, text: "가\t나" } }
  for (const pending of [false, true]) {
    const grants = new Grants("always-ask", "implement")
    grants.start(change)
    if (pending) expect(grants.request(select("U0", change))).toEqual(change)
    grants.start(sameTitle)
    expect(() => grants.request(select("U1", change))).toThrow(DesktopError)
    expect(() => grants.request(select("U2", change))).toThrow(DesktopError)
  }
})

test("R05-AC4 대기 승인과 실행 중인 호스트는 해당 targetId 취소만 즉시 반영한다", () => {
  const grants = new Grants("write", "implement")
  grants.start(first)
  grants.start(second)
  grants.request(select("U1", first))
  grants.request(select("U2", second))
  grants.cancel("U1")
  grants.cancel("U1")
  expect(() => grants.decide("U1", true)).toThrow(DesktopError)
  expect(() => grants.request(select("U3", first))).toThrow(DesktopError)
  expect(() => grants.host(frame("H1", first))).toThrow(DesktopError)
  grants.decide("U2", true)
  const host = grants.host(frame("H2", second))
  assert(host)
  grants.cancel("C2")
  grants.cancel("new3")
  expect(grants.check(host)).toBeUndefined()
  expect(() => grants.check({ ...host })).toThrow(DesktopError)
  const other = new Grants("yolo", "implement")
  other.start(second)
  other.host(frame("H2", second))
  expect(() => other.check(host)).toThrow(DesktopError)
  grants.cancel("H2")
  expect(() => grants.check(host)).toThrow(DesktopError)
  expect(() => grants.host(frame("H3", second))).toThrow(DesktopError)
})

test("R05-AC4 먼저 온 호스트의 취소와 호출 종료는 늦은 시작·동의·ID 재사용을 막는다", () => {
  const grants = new Grants("yolo", "implement")
  expect(grants.host(frame("H1", first))).toBeUndefined()
  grants.cancel("H1")
  expect(() => grants.start(first)).toThrow(DesktopError)
  grants.end("C1")
  grants.start(second)
  expect(() => grants.host(frame("H1", second))).toThrow(DesktopError)
  const host = grants.host(frame("H2", second))
  assert(host)
  grants.check(host)
  grants.check(host)
  grants.end("C2")
  expect(() => grants.check(host)).toThrow(DesktopError)
  expect(() => grants.start(second)).toThrow(DesktopError)
  expect(() => grants.host(frame("H3", second))).toThrow(DesktopError)
  expect(() => grants.end("C2")).toThrow(DesktopError)

  const normal = new Grants("always-ask", "implement")
  normal.start(first)
  normal.request(select("U1", first))
  normal.end("C1")
  expect(() => normal.decide("U1", true)).toThrow(DesktopError)
  const repeat = { ...first, toolCallId: "C2" }
  normal.start(repeat)
  expect(() => normal.request(select("U1", repeat))).toThrow(DesktopError)
  expect(normal.request(select("U2", repeat))).toEqual(repeat)
})

test.each(["always-ask", "always-ask-cached", "write"] as const)(
  "R05-AC2 %s에서는 시작보다 먼저 온 승인이나 승인 전 호스트가 재생되지 않는다",
  (mode) => {
    const grants = new Grants(mode, "implement")
    const request = select("U1", first)
    expect(() => grants.request(request)).toThrow(DesktopError)
    expect(() => grants.host(frame("H1", first))).toThrow(DesktopError)
    grants.start(first)
    expect(() => grants.request(request)).toThrow(DesktopError)
    expect(() => grants.host(frame("H2", first))).toThrow(DesktopError)
    grants.request(select("U2", first))
    grants.decide("U2", true)
    expect(() => grants.decide("U2", true)).toThrow(DesktopError)
    expect(() => grants.host(frame("H2", first))).toThrow(DesktopError)
    expect(() => grants.host(frame("H1", first))).toThrow(DesktopError)
  },
)

test("R05-AC2 승인에 쓴 원래 키 순서를 보존하고 호스트는 순서가 달라도 실제 인자 전체를 확인한다", () => {
  const change = {
    toolName: "desk_change",
    toolCallId: "C1",
    args: { text: "가   나", before: null, path: "가.txt" },
  }
  const request = select("U1", change)
  const grants = new Grants("write", "implement")
  grants.start(change)
  change.args.path = "다른.txt"
  const review = grants.request(request)
  expect(review.args.path).toBe("가.txt")
  review.args.path = "검토.txt"
  grants.decide("U1", true)
  const args = { path: "가.txt", before: null, text: "가   나" }
  const host = grants.host(frame("H1", { ...change, args }))
  assert(host && host.input.toolName === "desk_change")
  expect(host.input.args).toEqual(args)
  args.text = "가\t나"
  grants.check(host)
  host.input.args.text = "가\t나"
  expect(() => grants.check(host)).toThrow(DesktopError)
})

test("R05-AC5 모드 밖의 시작과 호스트 요청은 열지 않고 내장 ask는 승인 후보에서 제외한다", () => {
  const change = {
    ...first,
    toolName: "desk_change",
    args: { ...first.args, before: null, text: "새 글" },
  }
  const plan = { ...first, toolName: "desk_plan", args: { goal: "정리", steps: ["읽기", "요약"] } }
  const ask = { ...first, toolName: "ask", args: { html: "<form></form>" } }
  for (const [mode, forbidden] of [
    ["plan", change],
    ["implement", plan],
  ] as const) {
    const grants = new Grants("yolo", mode)
    expect(() => grants.start(forbidden)).toThrow(DesktopError)
    expect(() => grants.host(frame("H1", forbidden))).toThrow(DesktopError)
    expect(grants.start(ask)).toBeUndefined()
    expect(() => grants.host(frame("H2", ask))).toThrow(DesktopError)
  }
})

test("R05-AC4 시작 전이라도 잘못된 호스트 프레임과 허용하지 않은 인자는 보류하지 않는다", () => {
  const valid = frame("H1", first)
  for (const malformed of [
    null,
    { ...valid, type: "host_tool_cancel" },
    { ...valid, id: " " },
    { ...valid, toolCallId: 1 },
    { ...valid, toolName: "read" },
    { ...valid, approved: true },
    { ...valid, arguments: { path: "../가.txt" } },
    { ...valid, arguments: { ...first.args, extra: true } },
    { ...valid, arguments: null },
  ]) {
    const grants = new Grants("yolo", "implement")
    expect(() => grants.host(malformed)).toThrow(DesktopError)
  }
})

test("R05-AC2 승인 제목이 같아도 시작과 호스트의 원문이 다르면 두 도착 순서 모두 거절한다", () => {
  const change = {
    ...first,
    toolName: "desk_change",
    args: { ...first.args, before: null, text: "가   나" },
  }
  const mismatch = frame("H1", { ...change, args: { ...change.args, text: "가\t나" } })
  const normal = new Grants("write", "implement")
  normal.start(change)
  normal.request(select("U1", change))
  normal.decide("U1", true)
  expect(() => normal.host(mismatch)).toThrow(DesktopError)
  const yolo = new Grants("yolo", "implement")
  expect(yolo.host(mismatch)).toBeUndefined()
  expect(() => yolo.start(change)).toThrow(DesktopError)
})
