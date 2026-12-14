import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { measure } from "./entry"

const hash = "a".repeat(64)
const entry = { type: "message", id: "entry-01", timestamp: "2026-01-01T00:00:01.000Z" }
const usage = {
  input: 100,
  output: 17,
  cacheRead: 9,
  cacheWrite: 2,
  reasoningTokens: 3,
  totalTokens: 128,
  cost: { total: 0.000336 },
}
const message = {
  role: "assistant",
  provider: "vllm",
  model: "alpha",
  api: "openai-completions",
  timestamp: 1767225600000,
  stopReason: "stop",
  usage,
}

test("R07-AC2 원본 ID·발생 시각과 당시 측정값만 남기고 추론과 캐시를 다시 더하지 않는다", () => {
  const row = {
    ...entry,
    message: {
      ...message,
      responseId: "shared",
      content: [{ type: "thinking", thinking: "private" }],
      errorMessage: "private",
    },
  }
  expect(measure(row, hash)).toStrictEqual({
    sourceKey: "c84ac19456e6c10440fd9614454a3655013888e4f179f5b5de7f8ffef9da171b",
    rowHash: hash,
    measuredAt: 1767225600000,
    provider: "vllm",
    model: "alpha",
    api: "openai-completions",
    outcome: "completed",
    input: 100,
    output: 17,
    cacheRead: 9,
    cacheWrite: 2,
    cost: 0.000336,
    currency: null,
  })
})

test("R07-AC2 별도 보조 호출만 집계하고 부모 도구의 자식 사용량·요약·요청 내용은 버린다", () => {
  const task = { role: "toolResult", toolName: "task", details: { usage, results: [{ usage }] } }
  expect(measure({ ...entry, message: task }, hash)).toBeUndefined()
  expect(measure({ ...entry, type: "branch_summary", usage }, hash)).toBeUndefined()
  expect(measure({ ...entry, message: { ...message, role: "user" } }, hash)).toBeUndefined()
  const auxiliary = {
    ...entry,
    type: "model_usage",
    purpose: "task-label",
    provider: "bench",
    model: "alpha",
    request: "private",
    usage: { input: 220, output: 22, cacheRead: 0, cacheWrite: 0, totalTokens: 242 },
  }
  expect(measure(auxiliary, hash)).toStrictEqual({
    sourceKey: "6c5a61e993e12bd2d3da6e314c59601e544ed8d3a04a06192934140150cc711e",
    rowHash: hash,
    measuredAt: 1767225601000,
    provider: "bench",
    model: "alpha",
    api: null,
    outcome: "unknown",
    input: 220,
    output: 22,
    cacheRead: 0,
    cacheWrite: 0,
    cost: null,
    currency: null,
  })
})

test("R07-AC2 손상된 원본 ID·시각·해시는 원문 없이 거절한다", () => {
  const row = { ...entry, message }
  for (const id of [null, 1, "", "   ", "entry\n01", "e".repeat(129)]) {
    expect(() => measure({ ...row, id }, hash)).toThrow(new DesktopError("invalid"))
  }
  for (const timestamp of [undefined, 1, "1", "2026-02-30T00:00:00Z", "private"]) {
    expect(() => measure({ ...row, timestamp }, hash)).toThrow(new DesktopError("invalid"))
  }
  for (const timestamp of [entry.timestamp, -1, 0.1, Infinity, Number.MAX_SAFE_INTEGER]) {
    expect(() => measure({ ...entry, message: { ...message, timestamp } }, hash)).toThrow(
      new DesktopError("invalid"),
    )
  }
  for (const digest of [hash.slice(1), `${hash}a`, "z".repeat(64)]) {
    expect(() => measure(row, digest)).toThrow(new DesktopError("invalid"))
  }
})

function assistant(usage: unknown, stopReason = "stop") {
  return measure({ ...entry, message: { ...message, usage, stopReason } }, hash)
}

test("R07-AC2 누락과 전부 0은 미확인으로 두고 부분값은 총량에서 역산하지 않는다", () => {
  const unknown = { input: null, output: null, cacheRead: null, cacheWrite: null, cost: null }
  for (const sample of [
    undefined,
    null,
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
    { totalTokens: 235, cost: { total: null } },
    { output: 0, cost: null },
    { input: 10, tokensMissing: true },
    { output: 10, tokensMissingCalls: 1 },
  ]) {
    expect(assistant(sample)).toMatchObject(unknown)
  }
  expect(assistant({ output: 10, input: null, cacheRead: 0, totalTokens: 40 })).toMatchObject({
    ...unknown,
    output: 10,
    cacheRead: 0,
  })
  expect(assistant({ ...usage, cost: { total: 0 } })).toMatchObject({ input: 100, cost: null })
})

test("R07-AC2 수량·합계가 잘못된 행은 누락이나 부분합으로 대신하지 않는다", () => {
  const max = Number.MAX_SAFE_INTEGER
  for (const sample of [
    { input: "1" },
    { output: 0.5 },
    { cacheRead: -1 },
    { cacheWrite: NaN },
    { totalTokens: max + 1 },
    { reasoningTokens: -1 },
    { input: max, output: 1 },
    { tokensMissing: true, output: Infinity },
    { cost: { total: -1 } },
    { cost: { total: Infinity } },
    { cost: { total: Number.MAX_VALUE } },
    { cost: { input: "1", total: 1 } },
    { cost: { cacheRead: max, output: 1 } },
  ]) {
    expect(() => assistant(sample)).toThrow(new DesktopError("invalid"))
  }
  for (const sample of [
    { ...usage, totalTokens: 131 },
    { input: 10, totalTokens: 9 },
    { output: 1, reasoningTokens: 2 },
    { input: 10, reasoningTokens: 2, totalTokens: 11 },
  ]) {
    expect(() => assistant(sample)).toThrow(new DesktopError("conflict"))
  }
})

test("R07-AC2 중단·오류에도 보고된 수량을 보존하고 불명 종료를 성공으로 만들지 않는다", () => {
  const partial = { input: 440, output: 25, cacheRead: 10, cacheWrite: 0 }
  expect(assistant({ ...partial, totalTokens: 475 }, "aborted")).toMatchObject({
    ...partial,
    outcome: "aborted",
  })
  const failure = { input: 416, output: 45, cacheRead: 0, cacheWrite: 0 }
  expect(assistant({ ...failure, totalTokens: 461 }, "error")).toMatchObject({
    ...failure,
    outcome: "error",
  })
  expect(assistant(null, "error")).toMatchObject({ outcome: "error", input: null })
  expect(assistant(usage, "private")).toMatchObject({ outcome: "unknown" })
})

test("R07-AC2 발생 시각이 원본에만 있으면 해당 시각을 쓰고 응답 ID가 같아도 다른 행은 구별한다", () => {
  const response = { role: "assistant", responseId: "shared", usage }
  const row = { ...entry, message: response }
  const first = measure(row, hash)
  expect(first).toMatchObject({
    measuredAt: 1767225601000,
    provider: null,
    model: null,
    api: null,
    outcome: "unknown",
  })
  const next = measure({ ...row, id: "entry-02" }, "b".repeat(64))
  expect(next?.sourceKey).toBe("7c94cab5e912ece56532790666a923a5257a9cc1a1127840163051e83a41de4b")
  expect(next?.sourceKey).not.toEqual(first?.sourceKey)
})

test("R07-AC2 식별자에 섞인 주소·경로·인증 표식은 노출하지 않고 안전한 항목만 귀속한다", () => {
  const missing = { provider: null, model: null, api: null, output: 17 }
  for (const value of [
    "name@example.invalid",
    "model\ncommand",
    "file:///private",
    "C:\\test\\file",
    "../file",
    "dir/file.txt",
    "sk-proj-example",
    "ghp_example",
    "github_pat_example",
    "api_token_example",
    "eyJexample.example.example",
    "a".repeat(128),
    { id: "private" },
  ]) {
    const unsafe = { ...message, provider: value, model: value, api: value }
    expect(measure({ ...entry, message: unsafe }, hash)).toMatchObject(missing)
  }
  const mixed = { ...message, provider: "openai-codex", model: "gpt-5.1-codex-mini", api: " " }
  expect(measure({ ...entry, message: mixed }, hash)).toMatchObject({
    provider: "openai-codex",
    model: "gpt-5.1-codex-mini",
    api: null,
  })
})
