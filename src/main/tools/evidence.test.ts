import { expect, test } from "vitest"
import { type Frame, RpcError } from "../omp/rpc"
import { ToolEvidence, toolMessage } from "./evidence"

const user = { role: "user", content: "제목을 정해 줘" }
const final = { role: "assistant", content: [{ type: "text", text: "완료" }] }
const html = '<form><label>제목<input name="title"></label></form>'
const ask = {
  type: "toolCall",
  id: "tool-0",
  name: "ask",
  arguments: { html },
  partialArgs: `{ "html": ${JSON.stringify(html)} }`,
  streamIndex: 0,
}
const question = { role: "assistant", content: [ask] }
const answer = {
  role: "toolResult",
  toolCallId: ask.id,
  toolName: ask.name,
  content: [{ type: "text", text: 'User answers:\n{\n  "title": "첫 글"\n}' }],
  details: { answers: [{ name: "title", question: "제목", answer: "첫 글" }] },
  isError: false,
  timestamp: 100,
}

function message(value: unknown) {
  return { type: "message_end", message: value }
}

function start({ id, name, arguments: args }: { id: string; name: string; arguments: unknown }) {
  return { type: "tool_execution_start", toolCallId: id, toolName: name, args }
}

function end({
  toolCallId,
  toolName,
  content,
  details,
  isError,
}: Omit<typeof answer, "details" | "timestamp"> & { details?: unknown }) {
  return { type: "tool_execution_end", toolCallId, toolName, result: { content, details }, isError }
}

function observe(...frames: Frame[]) {
  const evidence = new ToolEvidence("plan")
  for (const frame of frames) evidence.event(frame)
  return evidence
}

function compare(evidence: ToolEvidence, ...messages: unknown[]) {
  const reader = evidence.reader()
  for (const value of messages) reader.message(value)
  return reader.complete()
}

test("R05-AC3 질문의 시작이 먼저 와도 같은 원문 표기와 답을 기록한 이력만 인정한다", () => {
  const evidence = observe(
    message(user),
    { type: "extension_ui_request", method: "form", html },
    start(ask),
    message(question),
    end(answer),
    message(answer),
    message(final),
  )
  const rewritten = { ...ask, partialArgs: JSON.stringify(ask.arguments) }
  expect(compare(evidence, user, { ...question, content: [rewritten] }, answer, final)).toBe(false)
  expect(compare(evidence, user, question, answer, final)).toBe(true)
  expect([user, question, answer, final].map(toolMessage)).toEqual([false, true, true, false])
})

const read = {
  type: "toolCall",
  id: "tool-1",
  name: "desk_read",
  arguments: { path: "가.txt" },
  partialArgs: '{"path":"가.txt"}',
}
const denied = {
  role: "toolResult",
  toolCallId: read.id,
  toolName: read.name,
  content: [{ type: "text", text: "Permission denied" }],
  details: {},
  isError: true,
}

test("R05-AC1 서명 OMP의 이중 오류 플래그만 같은 본문과 단일 원본 결과에 결합한다", () => {
  const request = { role: "assistant", content: [read] }
  const frame = end(denied)
  const failure = { ...frame, result: { ...frame.result, isError: true } }
  const live = (result: Frame) => observe(message(request), start(read), result, message(denied))
  const evidence = live(failure)
  expect(compare(evidence, request, denied)).toBe(true)
  expect(
    compare(evidence, request, {
      ...denied,
      content: [{ type: "text", text: "Permission denied!" }],
    }),
  ).toBe(false)
  for (const invalid of [
    { ...failure, isError: false },
    { ...failure, result: { ...failure.result, isError: false } },
    { ...failure, result: { ...failure.result, files: [] } },
    { ...failure, result: { ...failure.result, details: { answers: [] } } },
  ])
    expect(() => live(invalid)).toThrow(new RpcError("unsupported"))
})

test("R05-AC1 종료 순서가 뒤집힌 병렬 호출도 거절까지 모든 시작·종료와 원본 순서를 대조한다", () => {
  const both = { role: "assistant", content: [...final.content, read, ask] }
  const live = [
    message(both),
    start(read),
    start(ask),
    end(answer),
    end(denied),
    message(denied),
    message(answer),
  ]
  const evidence = observe(...live)
  expect(compare(evidence, both, denied, answer)).toBe(true)
  expect(compare(evidence, both, answer, denied)).toBe(false)
  expect(
    compare(evidence, { ...both, content: [...final.content, ask, read] }, denied, answer),
  ).toBe(false)
  expect(compare(evidence, both, denied)).toBe(false)
  expect(compare(evidence, both, denied, denied, answer)).toBe(false)
  for (const [i, frame] of live.entries()) {
    const incomplete = live.toSpliced(i, 1)
    const duplicate = live.toSpliced(i, 0, frame)
    for (const frames of [incomplete, duplicate]) {
      let partial: ToolEvidence
      try {
        partial = observe(...frames)
      } catch (error) {
        expect(error).toEqual(new RpcError("unsupported"))
        continue
      }
      expect(compare(partial, both, denied, answer)).toBe(false)
    }
  }
})

test("R05-AC5 실행 모드와 전체 인자를 검사하고 partialArgs는 원문과 해석 모두 대조한다", () => {
  const plan = {
    ...read,
    name: "desk_plan",
    arguments: { goal: "글", steps: ["요약"] },
    partialArgs: '{"steps":["요약"],"goal":"글"}',
  }
  const change = {
    ...read,
    name: "desk_change",
    arguments: { path: "가.txt", before: null, text: "글" },
    partialArgs: '{"path":"가.txt","before":null,"text":"글"}',
  }
  for (const [mode, allowed, forbidden] of [
    ["plan", plan, change],
    ["implement", change, plan],
  ] as const) {
    const evidence = new ToolEvidence(mode)
    const assistant = { role: "assistant", content: [allowed] }
    const result = {
      ...denied,
      toolName: allowed.name,
      isError: false,
      content: [{ type: "text", text: "확인" }],
    }
    for (const frame of [message(assistant), start(allowed), message(result), end(result)])
      evidence.event(frame)
    expect(compare(evidence, assistant, result)).toBe(true)
    for (const invalid of [
      forbidden,
      { ...read, name: "other" },
      { ...read, arguments: { path: "../가.txt" }, partialArgs: '{"path":"../가.txt"}' },
      {
        ...ask,
        arguments: { html, timeout: 0 },
        partialArgs: JSON.stringify({ html, timeout: 0 }),
      },
      {
        ...ask,
        arguments: { html: "x".repeat(65537) },
        partialArgs: JSON.stringify({ html: "x".repeat(65537) }),
      },
      { ...ask, partialArgs: "{" },
      { ...ask, partialArgs: ask.arguments },
      { ...ask, partialArgs: JSON.stringify({ html: `${html} ` }) },
      { ...ask, streamIndex: -1 },
    ]) {
      expect(() =>
        new ToolEvidence(mode).event(message({ ...assistant, content: [invalid] })),
      ).toThrow(new RpcError("unsupported"))
      expect(compare(evidence, { ...assistant, content: [invalid] }, result)).toBe(false)
    }
  }
})

test("R05-AC4 숨겨졌거나 원문과 다른 답변을 결과로 확정하지 않는다", () => {
  const live = [message(question), start(ask), end(answer), message(answer)]
  const evidence = observe(...live)
  for (const bad of [
    { ...answer, hidden: true },
    { ...answer, attachments: [] },
    { ...answer, content: [] },
    { ...answer, content: [{ type: "text", text: "답", private: true }] },
    { ...answer, content: [{ type: "image", data: "그림" }] },
    { ...answer, content: [{ type: "text", text: "가".repeat(90000) }] },
    { ...answer, content: [{ type: "text", text: "숨은\u202e문자" }] },
    { ...answer, details: { ...answer.details, files: [] } },
    {
      ...answer,
      details: { answers: [{ name: "title", question: "제목", answer: "답", hidden: true }] },
    },
    { ...answer, isError: "false" },
  ]) {
    expect(compare(evidence, question, bad)).toBe(false)
    expect(() => observe(message(question), start(ask), message(bad))).toThrow(
      new RpcError("unsupported"),
    )
  }
  for (const bad of [
    { ...answer, timestamp: 101 },
    { ...answer, details: { answers: [{ name: "title", question: "제목", answer: "다른 글" }] } },
    { ...answer, content: [{ type: "text", text: "다른 답" }] },
    { ...answer, isError: true },
    { ...answer, toolName: read.name },
    { ...answer, toolCallId: read.id },
  ]) {
    expect(compare(evidence, question, bad)).toBe(false)
  }
  for (const bad of [
    { ...question, display: false },
    { ...question, images: [] },
    { ...question, content: [{ ...ask, private: true }] },
  ]) {
    expect(compare(evidence, bad, answer)).toBe(false)
    expect(() => observe(message(bad))).toThrow(new RpcError("unsupported"))
  }
  const reader = evidence.reader()
  reader.message(question)
  reader.message(answer)
  expect(reader.complete()).toBe(true)
  expect(reader.complete()).toBe(false)
})

test("R05-AC1 승인 거절에도 원래 호출의 이름·인자·오류와 결과를 모두 확인해야 다음 메시지로 넘어간다", () => {
  const request = message({ role: "assistant", content: [read] })
  const started = start(read)
  const ended = end(denied)
  const result = message(denied)
  for (const frames of [
    [request, { ...started, args: { path: "나.txt" } }],
    [request, { ...started, toolName: "ask" }],
    [request, started, { ...ended, toolName: "ask" }],
    [request, started, { ...ended, isError: false }, result],
    [request, started, { ...ended, result: { content: final.content } }, result],
    [request, started, end({ ...denied, details: answer.details })],
    [request, started, { ...ended, result: { ...ended.result, files: [] } }],
    [request, started, ended, message(user), result],
    [request, started, ended, message(final), result],
    [request, started, ended, result, request],
    [request, started, ended, result, started],
    [started, result, request],
  ])
    expect(() => observe(...frames)).toThrow(new RpcError("unsupported"))
  const evidence = observe(request, started, ended)
  expect(compare(evidence, request.message)).toBe(false)
  evidence.event(result)
  expect(compare(evidence, request.message, denied)).toBe(true)
})

test("R05-AC4 도구가 없는 실행에도 잘못된 행이나 사용자로 위장한 호출을 끼워 넣지 못한다", () => {
  const evidence = observe(message(user), message(final))
  expect(compare(evidence, user, final)).toBe(true)
  expect(compare(evidence, user, question, answer, final)).toBe(false)
  expect(compare(evidence, { ...user, content: [ask] }, final)).toBe(false)
  for (const invalid of [null, {}, { role: "toolResult" }, { role: "assistant", content: [null] }])
    expect(compare(evidence, user, invalid)).toBe(false)
  expect(
    [null, { role: "toolResult" }, { ...question, content: [null, { type: "toolCall" }] }].map(
      toolMessage,
    ),
  ).toEqual([false, true, true])
})
