import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import type { Measurement } from "./measurement"
import { totals } from "./totals"

type Row = Measurement & { sessionId: string; projectId: string }

function row(id: string, values: Partial<Row> = {}): Row {
  return {
    sessionId: "parent",
    projectId: "project",
    sourceKey: id.repeat(64),
    rowHash: id.repeat(32) + "0".repeat(32),
    measuredAt: 1_700_000_000_000,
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
    ...values,
  }
}

test("R07-AC2 복제 구간을 제외한 원본은 재조회해도 부모 1534와 분기 128만 집계한다", () => {
  const beta = { input: 212, output: 23, cacheRead: 0, cacheWrite: 0, cost: null }
  const missing = { input: null, output: null, cacheRead: null, cacheWrite: null, cost: null }
  const result = totals([
    row("a"),
    row("b", { ...beta, model: "beta" }),
    row("c", {
      input: 440,
      output: 25,
      cacheRead: 10,
      cacheWrite: 0,
      cost: 0.001065,
      outcome: "aborted",
    }),
    row("d", {
      input: 416,
      output: 45,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.001147,
      outcome: "error",
    }),
    row("e", { ...beta, model: "gamma" }),
    row("1", { ...missing, model: "gamma" }),
    row("2", { ...missing, model: "gamma" }),
    row("f", { sessionId: "fork" }),
    row("a"),
  ])
  expect(result.all).toEqual({
    count: 8,
    incomplete: 2,
    input: 1480,
    output: 150,
    cacheRead: 28,
    cacheWrite: 4,
    total: 1662,
    cost: null,
    currency: null,
    unknownCosts: 8,
    aborted: 1,
    failed: 1,
  })
  expect(result.sessions).toMatchObject([
    { sessionId: "parent", count: 7, total: 1534, incomplete: 2, aborted: 1, failed: 1 },
    { sessionId: "fork", count: 1, total: 128, incomplete: 0, aborted: 0, failed: 0 },
  ])
  expect(result.projects).toMatchObject([{ projectId: "project", count: 8, total: 1662 }])
  expect(result.providers).toMatchObject([{ provider: "vllm", count: 8, total: 1662 }])
})

test("R07-AC2 사용 당시 Provider별로 누락과 0을 구별하고 단위가 확인된 비용만 더한다", () => {
  const result = totals(
    [
      row("a", { currency: "USD", cost: 0.25 }),
      row("b", { provider: "bench", input: 300, output: null, cacheRead: null, cacheWrite: 0 }),
      row("c", {
        provider: null,
        input: null,
        output: null,
        cacheRead: null,
        cacheWrite: null,
        cost: null,
      }),
      row("a", {
        sessionId: "other",
        projectId: "next",
        provider: "bench",
        currency: "USD",
        cost: 0,
      }),
      row("d", { currency: "USD", cost: 0.5 }),
      row("e", { currency: "USD", cost: null }),
    ].values(),
  )
  expect(result.all).toMatchObject({
    count: 6,
    total: 812,
    incomplete: 2,
    cost: 0.75,
    currency: "USD",
    unknownCosts: 3,
  })
  expect(result.providers).toMatchObject([
    { provider: "vllm", count: 3, total: 384, cost: 0.75, unknownCosts: 1 },
    {
      provider: "bench",
      count: 2,
      input: 400,
      output: 17,
      cacheRead: 9,
      cacheWrite: 2,
      total: 428,
      incomplete: 1,
      cost: 0,
      currency: "USD",
      unknownCosts: 1,
    },
    {
      provider: null,
      count: 1,
      total: null,
      incomplete: 1,
      cost: null,
      currency: null,
      unknownCosts: 1,
    },
  ])
  expect(result.projects).toMatchObject([
    { projectId: "project", total: 684, cost: 0.75, unknownCosts: 3 },
    { projectId: "next", total: 128, cost: 0, unknownCosts: 0 },
  ])
})

test("R07-AC2 통화가 섞인 범위만 이후 금액까지 미확인으로 분리한다", () => {
  const result = totals([
    row("a", { cost: 1, currency: "USD" }),
    row("b", { provider: "bench", cost: 2, currency: "EUR" }),
    row("c", { cost: 3, currency: "USD" }),
    row("d", { cost: null }),
  ])
  const mixed = { count: 4, total: 512, cost: null, currency: null, unknownCosts: 4 }
  expect(result.all).toMatchObject(mixed)
  expect(result.sessions).toMatchObject([mixed])
  expect(result.projects).toMatchObject([mixed])
  expect(result.providers).toMatchObject([
    { provider: "vllm", cost: 4, currency: "USD", unknownCosts: 1 },
    { provider: "bench", cost: 2, currency: "EUR", unknownCosts: 0 },
  ])
})

test("R07-AC2 같은 세션의 원본 해시·측정값 또는 프로젝트 귀속이 바뀌면 합계를 거부한다", () => {
  const changed: Partial<Row>[] = [
    { rowHash: "f".repeat(64) },
    { measuredAt: 1_700_000_000_001 },
    { provider: null },
    { model: "beta" },
    { api: null },
    { outcome: "error" },
    { input: 99 },
    { output: 18 },
    { cacheRead: 8 },
    { cacheWrite: 3 },
    { cost: null },
    { currency: "USD" },
    { projectId: "other" },
    { sourceKey: "b".repeat(64), projectId: "other" },
  ]
  for (const fields of changed) {
    const rows = [row("a"), row("b", { sessionId: "other" }), row("a", fields)]
    expect(() => totals(rows), JSON.stringify(fields)).toThrow(new DesktopError("conflict"))
  }
})

test("R07-AC2 잘못된 수치나 안전 범위를 넘는 토큰·비용 합계는 반환하지 않는다", () => {
  const max = Number.MAX_SAFE_INTEGER
  const invalid = [
    [row("a", { input: Number.NaN })],
    [row("a", { output: Number.POSITIVE_INFINITY })],
    [row("a", { cacheRead: -1 })],
    [row("a", { cacheWrite: 0.5 })],
    [row("a", { measuredAt: Number.NaN })],
    [row("a", { cost: Number.POSITIVE_INFINITY })],
    [row("a", { cost: -1, currency: "USD" })],
    [row("a", { input: max - 28 }), row("b", { sessionId: "other" })],
    [row("a", { cost: max, currency: "USD" }), row("b", { cost: 1, currency: "USD" })],
    [row("a", { cost: 0.25, currency: "USD" }), row("b", { cost: max, currency: "USD" })],
  ]
  for (const rows of invalid) {
    expect(() => totals(rows)).toThrow(new DesktopError("invalid"))
  }
})

test("R07-AC2 빈 범위와 일부 확인한 토큰 0은 서로 다른 부분합이다", () => {
  expect(totals([]).all).toMatchObject({ count: 0, incomplete: 0, total: null, cost: null })
  const result = totals([row("a", { input: null, output: null, cacheRead: 0, cacheWrite: null })])
  expect(result.all).toMatchObject({
    count: 1,
    incomplete: 1,
    input: null,
    output: null,
    cacheRead: 0,
    cacheWrite: null,
    total: 0,
  })
})
