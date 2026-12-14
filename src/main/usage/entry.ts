import { createHash } from "node:crypto"
import { z } from "zod"
import { DesktopError } from "../ipc"
import type { Measurement } from "./measurement"

const entryTime = z.iso.datetime()
const tokens = z.int().nonnegative().nullish()
const amount = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish()
const usage = z.object({
  input: tokens,
  output: tokens,
  cacheRead: tokens,
  cacheWrite: tokens,
  totalTokens: tokens,
  reasoningTokens: tokens,
  tokensMissing: z.boolean().nullish(),
  tokensMissingCalls: tokens,
  cost: z
    .object({
      input: amount,
      output: amount,
      cacheRead: amount,
      cacheWrite: amount,
      total: amount,
    })
    .nullish(),
})
// 프로필 문법 중 경로·주소와 구분할 수 있는 단일 식별자만 남긴다.
// 실제 표시 전에는 신뢰한 모델 목록과의 대조가 별도로 필요하다.
const credential =
  /(?:^|[._-])(?:sk|gh[pousr]|github_pat|hf|xox[baprs]|api[_-]?key|secret|password|token|bearer)(?:[._-]|$)|^(?:eyJ|AKIA|ASIA|AIza)|[a-z0-9]{24}/i
export function identifier(value: unknown) {
  return typeof value === "string" &&
    value.length <= 128 &&
    /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(value) &&
    !credential.test(value)
    ? value
    : null
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function outcome(reason: unknown) {
  if (reason === "aborted" || reason === "error") return reason
  return reason === "stop" ? "completed" : "unknown"
}

const optionalUsage = usage.nullish()

function reported(u: z.infer<typeof usage>) {
  const { input, output, cacheRead, cacheWrite, totalTokens, reasoningTokens, cost } = u
  // 추론은 출력에 포함된다. 출력이 누락됐을 때에도 합계의 하한만 검사한다.
  const minimum =
    (input ?? 0) + (output ?? reasoningTokens ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (!Number.isSafeInteger(minimum)) throw new DesktopError("invalid")
  if (
    cost &&
    (cost.input ?? 0) + (cost.output ?? 0) + (cost.cacheRead ?? 0) + (cost.cacheWrite ?? 0) >
      Number.MAX_SAFE_INTEGER
  )
    throw new DesktopError("invalid")
  const complete = input != null && output != null && cacheRead != null && cacheWrite != null
  if (
    (output != null && (reasoningTokens ?? 0) > output) ||
    (totalTokens != null && (minimum > totalTokens || (complete && minimum !== totalTokens)))
  )
    throw new DesktopError("conflict")

  // 19.6.1은 사용량을 보내지 않은 응답도 모든 토큰과 비용을 0으로 기록한다.
  if (u.tokensMissing || u.tokensMissingCalls || !(input || output || cacheRead || cacheWrite))
    return null
  return u
}

export function measure(row: Record<string, unknown>, rowHash: string): Measurement | undefined {
  if (row.type !== "message" && row.type !== "model_usage") return
  const m = row.type === "message" ? row.message : row
  if (!record(m)) throw new DesktopError("invalid")
  if (row.type === "message" && m.role !== "assistant") return
  const time = entryTime.safeParse(row.timestamp)
  if (
    typeof row.id !== "string" ||
    row.id.length > 128 ||
    !/^[^\p{C}\p{Z}]+$/u.test(row.id) ||
    typeof rowHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(rowHash) ||
    !time.success
  )
    throw new DesktopError("invalid")
  const measuredAt =
    row.type === "message" && m.timestamp !== undefined ? m.timestamp : Date.parse(time.data)
  if (
    typeof measuredAt !== "number" ||
    !Number.isSafeInteger(measuredAt) ||
    measuredAt < 0 ||
    measuredAt > 8_640_000_000_000_000
  )
    throw new DesktopError("invalid")
  const parsed = optionalUsage.safeParse(m.usage)
  if (!parsed.success) throw new DesktopError("invalid")
  const u = parsed.data
  const known = u && reported(u)
  return {
    sourceKey: createHash("sha256")
      .update(JSON.stringify([row.type, row.id]))
      .digest("hex"),
    rowHash,
    measuredAt,
    provider: identifier(m.provider),
    model: identifier(m.model),
    api: identifier(m.api),
    outcome: outcome(m.stopReason),
    input: known?.input ?? null,
    output: known?.output ?? null,
    cacheRead: known?.cacheRead ?? null,
    cacheWrite: known?.cacheWrite ?? null,
    cost: u?.cost?.total || null,
    currency: null,
  }
}
