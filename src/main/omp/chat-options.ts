import { z } from "zod"
import { catalogSchema } from "../../shared/catalog"
import type { ModelChoice, Options } from "../../shared/chat"
import { draft } from "../../shared/session"
import { matchesTools, type ToolMode } from "../tools/registry"
import { readModels } from "./catalog"
import { type Rpc, RpcError } from "./rpc"

const { provider, id, reasoning } = catalogSchema.shape.models.element.shape
const model = z.object({ provider, id, reasoning })
const level = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"])
const selector = z.union([level, z.literal("auto")])
const available = z.object({ levels: z.array(level).min(1).max(64) })
const state = z.object({
  model: model.extend({ api: z.string() }),
  thinkingLevel: level.optional(),
  configuredThinkingLevel: selector.optional(),
  thinkingLevels: z.array(selector).max(64),
  dumpTools: z.unknown(),
  goal: z.null(),
  autoCompactionEnabled: z.literal(false),
  interruptMode: z.enum(["wait", "immediate"]),
  steeringMode: z.literal("one-at-a-time"),
  followUpMode: z.literal("one-at-a-time"),
  isSettled: z.boolean(),
  isStreaming: z.boolean(),
  isCompacting: z.boolean(),
  hasPendingAsyncWork: z.boolean(),
  queuedMessageCount: z.int().nonnegative(),
  queuedMessages: z.object({
    steering: z.array(z.string()),
    followUp: z.array(z.string()),
    liveSteered: z.int().nonnegative(),
  }),
})
type State = z.infer<typeof state>
type ChatRpc = Pick<Rpc, "request"> & { readonly toolMode?: ToolMode }

function same(a: ModelChoice, b?: ModelChoice) {
  return a.provider === b?.provider && a.id === b.id
}

async function readState(rpc: ChatRpc, preparing = false) {
  const result = state.safeParse(await rpc.request("get_state"))
  if (
    !result.success ||
    !matchesTools(result.data.dumpTools, rpc.toolMode) ||
    (!preparing && result.data.interruptMode !== "wait")
  )
    throw new RpcError("unsupported")
  const s = result.data
  const { steering, followUp, liveSteered } = s.queuedMessages
  // 이미 가져간 추가 지시는 배열에는 남지만 대기 수에서 빠진다.
  if (
    liveSteered > steering.length ||
    steering.length - liveSteered + followUp.length !== s.queuedMessageCount
  )
    throw new RpcError("unsupported")
  if (s.isCompacting || s.hasPendingAsyncWork) throw new RpcError("busy")
  return s
}

function idle(s: State) {
  if (!s.isSettled || s.isStreaming || s.queuedMessageCount || s.queuedMessages.liveSteered)
    throw new RpcError("busy")
  return s
}

export async function prepareChat(rpc: ChatRpc): Promise<void> {
  idle(await readState(rpc, true))
  await rpc.request("set_interrupt_mode", { mode: "wait" })
  idle(await readState(rpc))
}

function supported(s: State) {
  return s.model.api === "openai-completions" && s.model.provider === "vllm"
}

function fixed(s: State) {
  const thinking = s.thinkingLevel
  if (thinking !== s.configuredThinkingLevel) return false
  // 추론이 없는 모델은 두 필드가 모두 없거나 명시적인 off다.
  return s.model.reasoning
    ? thinking !== undefined && s.thinkingLevels.includes(thinking)
    : thinking === undefined || thinking === "off"
}

async function describe(
  rpc: ChatRpc,
  models: Options["models"],
  confirmed?: ModelChoice,
  selected?: State,
): Promise<Options> {
  const choices = available.safeParse(await rpc.request("get_available_thinking_levels"))
  if (!choices.success) throw new RpcError("unsupported")
  const s = await readState(rpc)
  if (selected && !matches(idle(s), selected)) throw new RpcError("conflict")
  const { model: current, thinkingLevel: thinking } = s
  const levels = choices.data.levels.filter((value) =>
    current.reasoning ? s.thinkingLevels.includes(value) : value === "off",
  )
  const candidate = models.find((m) => same(m, current))
  return {
    model: { provider: current.provider, id: current.id },
    models,
    levels,
    thinking,
    confirmed:
      same(current, confirmed) &&
      supported(s) &&
      candidate?.reasoning === current.reasoning &&
      fixed(s) &&
      levels.includes(thinking ?? "off"),
  }
}

export async function options(rpc: ChatRpc, confirmed?: ModelChoice): Promise<Options> {
  const models = await readModels(rpc)
  return describe(rpc, models, confirmed)
}

async function switchModel(rpc: ChatRpc, target: z.infer<typeof model>) {
  const result = model.safeParse(
    await rpc.request("set_model", { provider: target.provider, modelId: target.id }),
  )
  if (!result.success || !same(result.data, target) || result.data.reasoning !== target.reasoning)
    throw new RpcError("conflict")
  const s = idle(await readState(rpc))
  if (!same(s.model, target) || s.model.reasoning !== target.reasoning)
    throw new RpcError("conflict")
  return s
}

function matches(s: State, before: State) {
  return (
    same(s.model, before.model) &&
    s.model.api === before.model.api &&
    s.model.reasoning === before.model.reasoning &&
    s.thinkingLevel === before.thinkingLevel &&
    s.configuredThinkingLevel === before.configuredThinkingLevel
  )
}

async function restore(rpc: ChatRpc, before: State) {
  let s = idle(await readState(rpc))
  if (!same(s.model, before.model)) s = await switchModel(rpc, before.model)
  if (!matches(s, before) && before.configuredThinkingLevel !== undefined) {
    await rpc.request("set_thinking_level", { level: before.configuredThinkingLevel })
    s = idle(await readState(rpc))
  }
  return matches(s, before)
}

export async function chooseModel(
  rpc: ChatRpc,
  choice: ModelChoice,
  thinking?: string,
): Promise<Options> {
  const models = await readModels(rpc)
  const target = models.find((m) => same(m, choice))
  if (
    !target ||
    (thinking !== undefined &&
      (!level.safeParse(thinking).success || (!target.reasoning && thinking !== "off")))
  )
    throw new RpcError("unsupported")
  const before = idle(await readState(rpc))
  let mutating = !same(before.model, target)
  try {
    const selected = mutating ? await switchModel(rpc, target) : before
    if (!supported(selected)) throw new RpcError("unsupported")
    const current = await describe(rpc, models, target, selected)
    if (thinking === undefined) return current
    if (!current.levels.includes(thinking)) throw new RpcError("unsupported")
    if (current.confirmed && current.thinking === thinking) return current
    mutating = true
    await rpc.request("set_thinking_level", { level: thinking })
    const applied = idle(await readState(rpc))
    if (
      !same(applied.model, target) ||
      !supported(applied) ||
      applied.model.reasoning !== target.reasoning ||
      !fixed(applied) ||
      applied.thinkingLevel !== thinking
    )
      throw new RpcError("conflict")
    return { ...current, thinking: applied.thinkingLevel, confirmed: true }
  } catch (error) {
    if (mutating && !(await restore(rpc, before).catch(() => false)))
      throw new RpcError("disconnected")
    throw error
  }
}

export async function checkChat(
  rpc: ChatRpc,
  expected: ModelChoice,
  thinking: string | undefined,
  streaming: boolean,
): Promise<unknown> {
  const s = await readState(rpc)
  if (!supported(s)) throw new RpcError("unsupported")
  if (streaming) {
    if (!s.isStreaming || s.isSettled) throw new RpcError("busy")
  } else idle(s)
  if (!same(s.model, expected) || s.thinkingLevel !== thinking || !fixed(s))
    throw new RpcError("conflict")
  return s.queuedMessages
}

// RPC에는 확장 없는 원문 전송 옵션이 없다. 대기·복구도 같은 본문을 그대로 검사한다.
export function checkInput(body: string): void {
  if (
    !draft.shape.body.safeParse(body).success ||
    !body.trim() ||
    body.includes("\0") ||
    !body.isWellFormed()
  )
    throw new RpcError("invalid")
  if (
    /(?:^|[\s\p{Ps}\p{Pi}`'">])(?:[/!$]|\+\d)/u.test(body) ||
    /[@^]|\/skill:|(?:agent|session|git|pr|issue|mcp|ssh|help):\/\/|ultrathink|chillax|orchestrate|workflowz|jevify/i.test(
      body,
    )
  )
    throw new RpcError("denied")
}
