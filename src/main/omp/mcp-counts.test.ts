import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { mcpCounts } from "./mcp-counts"

test("마지막 동명 선언만 세고 비활성은 정상 전송 건수에 포함하며 이름과 설정은 반환하지 않는다", () => {
  const bytes = Buffer.from(`{
    "mcpServers": null,
    "mcpServers": {
      "demo:local A": {"command":"가상", "url":"", "env":{"KEY":"sample-value"}},
      "demo:local B": {"type":"stdio", "command":"sample", "enabled":false},
      "remote": {"command":"ignored", "enabled":false},
      "remote": {"type":"http", "url":"sample-address", "command":"", "enabled":true},
      "events": {"type":"sse", "url":"sample-stream", "headers":{"KEY":"sample-header"},
                 "enabled":true, "enabled":false},
      "mixed": {"type":"http", "url":"sample-address", "command":"sample", "enabled":false}
    }
  }`)
  expect(mcpCounts(bytes)).toStrictEqual({ stdio: 2, http: 1, sse: 1, invalid: 1, disabled: 2 })
})

test("BOM·깨진 UTF-8·잘못된 JSON과 최상위 구조 오류는 원문이나 원인 없는 invalid로만 전달한다", () => {
  for (const bytes of [
    Buffer.from("\uFEFF{}"),
    Buffer.concat([Buffer.from('{"other":"'), Buffer.from([0xff]), Buffer.from('"}')]),
    Buffer.from('{"sample-private":bad}'),
    Buffer.from("null"),
    Buffer.from("[]"),
    Buffer.from("1"),
    Buffer.from('{"mcpServers":null}'),
    Buffer.from('{"mcpServers":[]}'),
    Buffer.from('{"mcpServers":"sample-private"}'),
  ]) {
    try {
      mcpCounts(bytes)
    } catch (error) {
      expect(error).toBeInstanceOf(DesktopError)
      expect(error).toMatchObject({ code: "invalid", message: "invalid" })
      expect(error).not.toHaveProperty("cause")
      continue
    }
    expect.fail("형식 오류를 허용함")
  }
})

test("이름·객체·전송·활성 형식이 맞지 않는 선언은 각각 한 번만 확인 필요로 센다", () => {
  const local = { command: "sample", enabled: false }
  const mcpServers = {
    ["x".repeat(100)]: local,
    ["x".repeat(101)]: local,
    "": local,
    "a  b": local,
    "a/b": local,
    "a ": local,
    empty: null,
    list: [],
    text: "sample",
    missing: { url: "sample" },
    blank: { command: "" },
    number: { command: 1 },
    address: { type: "http", url: {} },
    stream: { type: "sse", url: "" },
    both: { ...local, url: "sample" },
    unknown: { ...local, type: "constructor" },
    flag: { ...local, enabled: "false" },
    unset: { ...local, enabled: null },
  }
  const counts = mcpCounts(Buffer.from(JSON.stringify({ mcpServers })))
  expect(counts).toStrictEqual({ stdio: 1, http: 0, sse: 0, invalid: 17, disabled: 1 })
})

test("특수 키는 JSON 자체 속성으로만 세며 다음 빈 구성으로 이전 결과가 넘어가지 않는다", () => {
  const bytes = Buffer.from(`{"mcpServers":{
    "__proto__":{"command":"sample"},
    "constructor":{"type":"http","url":"sample"},
    "prototype":{"type":"sse","url":"sample"},
    "hasOwnProperty":{"__proto__":{"command":"sample"}}
  }}`)
  expect(mcpCounts(bytes)).toStrictEqual({ stdio: 1, http: 1, sse: 1, invalid: 1, disabled: 0 })
  for (const text of ['{"__proto__":{"mcpServers":{"a":{}}}}', '{"mcpServers":{}}']) {
    expect(mcpCounts(Buffer.from(text))).toStrictEqual({
      stdio: 0,
      http: 0,
      sse: 0,
      invalid: 0,
      disabled: 0,
    })
  }
})
