import { randomUUID } from "node:crypto"
import { expect, test } from "vitest"
import { terminalApi } from "./terminal"

const topic = {
  projectId: randomUUID(),
  workspaceId: randomUUID(),
  terminalId: randomUUID(),
  generation: randomUUID(),
  seq: 4,
  delivery: "ok",
}
const requestId = randomUUID()
test("R08-AC4 직접 누른 키와 한글은 보내되 붙여넣은 명령·터미널 제어 시퀀스를 키 하나로 위장할 수 없다", () => {
  const input = (text: string) =>
    terminalApi.input.request.safeParse({ requestId, input: { ...topic, text } }).success
  for (const text of [
    "글",
    "한글 조합",
    "\r",
    "\t",
    "\x03",
    "\x7f",
    "\x1b[A",
    "\x1b[1;5C",
    "\x1bOP",
  ])
    expect(input(text)).toBe(true)
  for (const text of [
    "",
    "echo one\recho two",
    "\r\n",
    "\x1b]52;bad\x07",
    "\0",
    "ok\u2028pwd",
    "\udbff",
    "a".repeat(257),
  ])
    expect(input(text)).toBe(false)
})
test("R08-AC4·5 확인할 원문에 숨은 제어나 애매한 대상이 있으면 보내지 않는다", () => {
  const valid = (text: string, extra = {}) =>
    terminalApi.paste.request.safeParse({ requestId, input: { ...topic, text, ...extra } }).success
  expect(valid("한글\t유지\r\n다음 줄")).toBe(true)
  for (const input of ["\0", "a\x1b[2J", "a\u202eb", "\x9b", "\udfff", "x".repeat(65537)])
    expect(valid(input)).toBe(false)
  for (const extra of [
    { generation: "" },
    { seq: -1 },
    { cwd: "D:" },
    { shellId: "powershell" },
    { delivery: "closed" },
    { args: ["cmd"] },
  ])
    expect(valid("test", extra)).toBe(false)
})
