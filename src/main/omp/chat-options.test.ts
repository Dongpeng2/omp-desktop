import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { checkChat, checkInput, chooseModel, options, prepareChat } from "./chat-options"
import { Rpc } from "./rpc"

const alpha = { provider: "vllm", id: "alpha" }
const gamma = { provider: "vllm", id: "gamma" }
const models = [
  { ...alpha, name: "Alpha", reasoning: false },
  { ...gamma, name: "Gamma", reasoning: true },
]
const levels = ["off", "low", "medium", "high"]
const idle = {
  model: models[0],
  thinkingLevels: [],
  dumpTools: [],
  goal: null,
  autoCompactionEnabled: false,
  isStreaming: false,
  isSettled: true,
  hasPendingAsyncWork: false,
  isCompacting: false,
  interruptMode: "wait",
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  queuedMessageCount: 0,
  queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
}
const reasoning = {
  model: models[1],
  thinkingLevels: ["off", "auto", "low", "medium", "high"],
  thinkingLevel: "medium",
  configuredThinkingLevel: "medium",
}

// 19.6.0의 세션 전용 JSONL 응답. 프로필 쓰기나 다른 명령은 허용하지 않는다.
async function connect(fields: Record<string, unknown> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-chat-options-"))
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const {state, models, levels} = JSON.parse(process.argv[1])
    const send = frame => console.log(JSON.stringify(frame))
    send({type:'ready', protocolVersion:1, supportedProtocolVersions:[1], maxFrameBytes:1048576})
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id, type: command, mode, provider, modelId, level, role, persist} = JSON.parse(line)
      if (role !== undefined || persist !== undefined) process.exit(1)
      let data
      switch(command) {
        case 'get_state': data = {...state, systemPrompt:'private', model:{api:'openai-completions',...state.model, baseUrl:'private'}}; break
        case 'get_available_models': data = {models:models.map(m => ({...m, headers:{key:'private'}}))}; break
        case 'get_available_thinking_levels':
          data = {levels:state.model.reasoning ? levels : ['off']}
          if (state.started) Object.assign(state,{isStreaming:true,isSettled:false})
          break
        case 'set_interrupt_mode': if (!state.ignored) state.interruptMode=mode; break
        case 'set_model': {
          const model=models.find(m => m.provider === provider && m.id === modelId)
          if (!model) process.exit(1)
          state.model = model
          state.thinkingLevel = state.configuredThinkingLevel = model.reasoning ? 'high' : undefined
          state.thinkingLevels = model.reasoning ? ['auto', ...levels] : []
          data = state.wrongReply === modelId ? models[0] : model
          break
        }
        case 'set_thinking_level':
          if (!state.ignoreLevels?.includes(level)) state.thinkingLevel = state.configuredThinkingLevel = level
          break
        default: process.exit(1)
      }
      send({type:'response', id, command, success:true, data})
    })`,
      JSON.stringify({ state: { ...idle, ...fields }, models, levels }),
    ],
    {
      cwd,
      env: { SystemRoot: process.env.SystemRoot },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    },
  )
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const rpc = await Rpc.connect(child, () => {}, { timeoutMs: 3000 })
  onTestFinished(() => rpc.terminate())
  return rpc
}

test("R04-AC4 실제 후보·추론만 표시하며 같은 ID의 다른 제공자나 미지정 역할은 확정하지 않는다", async () => {
  const rpc = await connect(reasoning)
  expect(await options(rpc, gamma)).toStrictEqual({
    model: gamma,
    models,
    levels,
    thinking: "medium",
    confirmed: true,
  })
  expect((await options(rpc, { ...gamma, provider: "other" })).confirmed).toBe(false)
  expect((await options(rpc)).confirmed).toBe(false)
})

test("R04-AC4 송신 경로가 불명확하거나 고정 설정과 달리 모델을 바꿀 수 있으면 보내지 않는다", async () => {
  const initial = { ...alpha, name: "Alpha", reasoning: false }
  for (const target of [
    { ...initial, api: "unverified-api" },
    { ...initial, api: null },
    { ...initial, provider: "fireworks", id: "accounts/fireworks/models/example-fast" },
  ]) {
    const rpc = await connect({ model: target })
    await expect(checkChat(rpc, target, undefined, false)).rejects.toMatchObject({
      code: "unsupported",
    })
  }
})

test("R04-AC4 자동 추론이나 지원하지 않는 실효값으로는 보내지 않되 재선택은 허용한다", async () => {
  const auto = await connect({ ...reasoning, configuredThinkingLevel: "auto" })
  expect(await options(auto, gamma)).toMatchObject({ confirmed: false, thinking: "medium", levels })
  const missing = await connect({
    ...reasoning,
    thinkingLevel: undefined,
    configuredThinkingLevel: undefined,
  })
  expect((await options(missing, gamma)).confirmed).toBe(false)
  const invalid = await connect({
    ...reasoning,
    thinkingLevel: "high",
    configuredThinkingLevel: "low",
  })
  expect((await options(invalid, gamma)).confirmed).toBe(false)
  const plain = await connect()
  expect(await options(plain, alpha)).toMatchObject({
    confirmed: true,
    levels: ["off"],
    model: alpha,
  })
  const gone = { ...alpha, id: "gone" }
  const unknown = await connect({ model: { ...models[0], ...gone } })
  expect((await options(unknown, gone)).confirmed).toBe(false)
})

test("R04-AC7 실행이 없는 세션만 wait로 준비하며 성공 응답 뒤에도 실제 대기 모드를 조회한다", async () => {
  const rpc = await connect({ interruptMode: "immediate" })
  await prepareChat(rpc)
  expect(await rpc.request("get_state")).toMatchObject({ interruptMode: "wait" })
  const ignored = await connect({ interruptMode: "immediate", ignored: true })
  await expect(prepareChat(ignored)).rejects.toMatchObject({ code: "unsupported" })
  const busy = await connect({ isSettled: false, interruptMode: "immediate" })
  await expect(prepareChat(busy)).rejects.toMatchObject({ code: "busy" })
  expect(await busy.request("get_state")).toMatchObject({ interruptMode: "immediate" })
})

const running = { isSettled: false, isStreaming: true }
test("R04-AC7 두 대기 종류는 실제 스트리밍 중에만 허용하고 이미 소비된 지시를 유휴로 보지 않는다", async () => {
  const plain = await connect()
  expect(await checkChat(plain, alpha, undefined, false)).toEqual(idle.queuedMessages)
  await expect(checkChat(plain, alpha, undefined, true)).rejects.toMatchObject({ code: "busy" })
  const queue = { steering: ["소비됨", "지시"], followUp: ["후속"], liveSteered: 1 }
  const active = await connect({
    ...running,
    ...reasoning,
    queuedMessages: queue,
    queuedMessageCount: 2,
  })
  expect(await checkChat(active, gamma, "medium", true)).toStrictEqual(queue)
  await expect(checkChat(active, gamma, "medium", false)).rejects.toMatchObject({ code: "busy" })
  const unresolved = await connect({
    queuedMessages: { steering: ["소비됨"], followUp: [], liveSteered: 1 },
  })
  await expect(checkChat(unresolved, alpha, undefined, false)).rejects.toMatchObject({
    code: "busy",
  })
})

test.each([
  { dumpTools: [{ name: "read" }] },
  { dumpTools: undefined },
  { goal: { active: true } },
  { autoCompactionEnabled: true },
  { steeringMode: "all" },
  { followUpMode: "all" },
  { queuedMessages: { ...idle.queuedMessages, steering: ["숨은 지시"] } },
  { queuedMessages: { ...idle.queuedMessages, liveSteered: 1 } },
  { queuedMessageCount: 1 },
  { hasPendingAsyncWork: undefined },
])("R04-AC7 준비와 대기 전송에서 도구·보조 작업·불명확한 큐를 차단한다 (%#)", async (fields) => {
  const plain = await connect(fields)
  await expect(prepareChat(plain)).rejects.toMatchObject({ code: "unsupported" })
  const active = await connect({ ...running, ...fields })
  await expect(checkChat(active, alpha, undefined, true)).rejects.toMatchObject({
    code: "unsupported",
  })
})

test("R04-AC4 제공자 또는 추론이 달라지면 송신하지 않는다", async () => {
  const rpc = await connect(reasoning)
  await expect(
    checkChat(rpc, { ...gamma, provider: "another" }, "medium", false),
  ).rejects.toMatchObject({ code: "conflict" })
  await expect(checkChat(rpc, gamma, "low", false)).rejects.toMatchObject({ code: "conflict" })
  const auto = await connect({ ...reasoning, ...running, configuredThinkingLevel: "auto" })
  await expect(checkChat(auto, gamma, "medium", true)).rejects.toMatchObject({ code: "conflict" })
})

test("R04-AC4 역할 저장 없이 모델을 바꾸고 지원하는 추론을 같은 세션에서 확정한다", async () => {
  const rpc = await connect()
  expect(await chooseModel(rpc, gamma, "low")).toStrictEqual({
    model: gamma,
    models,
    levels,
    thinking: "low",
    confirmed: true,
  })
  expect(await chooseModel(rpc, gamma, "medium")).toMatchObject({
    thinking: "medium",
    confirmed: true,
  })
  expect(await checkChat(rpc, gamma, "medium", false)).toEqual(idle.queuedMessages)
  expect(await chooseModel(rpc, alpha)).toMatchObject({ model: alpha, confirmed: true })
  await expect(chooseModel(rpc, alpha, "high")).rejects.toMatchObject({ code: "unsupported" })
  await expect(chooseModel(rpc, gamma, "auto")).rejects.toMatchObject({ code: "unsupported" })
  await expect(chooseModel(rpc, { ...gamma, provider: "other" })).rejects.toMatchObject({
    code: "unsupported",
  })
  expect(await options(rpc, alpha)).toMatchObject({ model: alpha, confirmed: true })
})

test("R04-AC4 성공 응답과 실제 모델·추론이 다르면 직전 모델과 수준까지 복구한다", async () => {
  const rpc = await connect({ ...reasoning, ignoreLevels: ["off"] })
  await expect(chooseModel(rpc, alpha, "off")).rejects.toMatchObject({ code: "conflict" })
  expect(await options(rpc, gamma)).toMatchObject({
    model: gamma,
    thinking: "medium",
    confirmed: true,
  })
  const mismatch = await connect({ wrongReply: "gamma" })
  await expect(chooseModel(mismatch, gamma)).rejects.toMatchObject({ code: "conflict" })
  expect(await options(mismatch, alpha)).toMatchObject({ model: alpha, confirmed: true })
  const unsupported = await connect()
  await expect(chooseModel(unsupported, gamma, "max")).rejects.toMatchObject({
    code: "unsupported",
  })
  expect(await options(unsupported, alpha)).toMatchObject({ model: alpha, confirmed: true })
})

test("R04-AC4 복구 명령이 성공해도 실효 추론이 다르면 연결을 폐기하도록 알린다", async () => {
  const rpc = await connect({ ...reasoning, ignoreLevels: ["off", "medium"] })
  await expect(chooseModel(rpc, alpha, "off")).rejects.toMatchObject({ code: "disconnected" })
})

test.each([
  running,
  { isSettled: false },
  { isCompacting: true },
  { hasPendingAsyncWork: true },
  { queuedMessageCount: 1, queuedMessages: { ...idle.queuedMessages, followUp: ["후속"] } },
])("R04-AC4 실제 유휴까지 현재 모델·추론을 바꾸지 않는다 (%#)", async (fields) => {
  const rpc = await connect({ ...reasoning, ...fields })
  await expect(chooseModel(rpc, alpha)).rejects.toMatchObject({ code: "busy" })
  await expect(chooseModel(rpc, gamma, "low")).rejects.toMatchObject({ code: "busy" })
  expect(await rpc.request("get_state")).toMatchObject({ model: gamma, thinkingLevel: "medium" })
})

test("R04-AC4 추론 후보 조회 도중 시작된 실행에도 적용값을 바꾸지 않는다", async () => {
  const rpc = await connect({ ...reasoning, started: true })
  await expect(chooseModel(rpc, gamma, "low")).rejects.toMatchObject({ code: "busy" })
  expect(await rpc.request("get_state")).toMatchObject({ model: gamma, thinkingLevel: "medium" })
})

test("R04-AC7 모든 입력 경로에서 인용·인라인 자동 첨부, 치환, 명령 및 예산 지시를 거부한다", () => {
  for (const text of [
    " \r\n /session delete",
    "/model",
    "본문\n\t!echo",
    "문장 `$cmd`",
    "본문 /dryprobe 인수",
    "인라인/skill:dryprobe",
    "(`@./hidden.txt`)",
    "[@./folder]",
    '@"memo 한글.txt"',
    "한글^model",
    ...["agent", "session", "git", "pr", "issue", "mcp", "ssh", "help"].map(
      (s) => `인라인 ${s}://1`,
    ),
    "ultraTHINK",
    "Chillax",
    "orchestrate",
    "workflowz",
    "jevify",
    "본문\n+20.5k!",
    "요청 `+2M`",
  ])
    expect(() => checkInput(text), text).toThrow("denied")
  for (const text of ["", "  \n\t", "한글\0끝", "\uD800", "가".repeat(1024 * 1024 + 1)]) {
    expect(() => checkInput(text)).toThrow("invalid")
  }
  checkInput("  안녕하세요!\n한글로 설명해 줘. src/main.ts 및 https://example.org/a")
})
