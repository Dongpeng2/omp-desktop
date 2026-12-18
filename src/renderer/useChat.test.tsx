// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createRef, Profiler } from "react"
import { afterEach, expect, test, vi } from "vitest"
import type { ChatState, ChatUpdate, Draft, Options, Send } from "../shared/chat"
import type { CodeSelection } from "../shared/files"
import type { Snapshot } from "../shared/session"
import { SessionView } from "./SessionView"

const scope = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
}
const link = { ...scope, generation: crypto.randomUUID() }
const active: Snapshot = {
  generation: link.generation,
  session: {
    ...scope,
    title: "설계",
    revision: 1,
    pinned: false,
    folder: "active",
    kind: "local",
    state: "idle",
  },
  workspace: {
    projectId: scope.projectId,
    workspaceId: scope.workspaceId,
    kind: "local",
    displayPath: "작업 폴더",
  },
  draft: { body: "", revision: 2 },
  history: { messages: [], totalMessages: 0 },
}
const idle: ChatState = { ...link, phase: "idle", seq: 0, queue: [], held: [], messages: [] }
const model = { provider: "vllm", id: "gamma" }
const options: Options = {
  model,
  models: [{ ...model, name: "Gamma", reasoning: true }],
  levels: ["low", "high"],
  thinking: "low",
  confirmed: true,
}
const runId = crypto.randomUUID()
function ok<T>(data: T) {
  return { requestId: crypto.randomUUID(), ok: true as const, data }
}

function setup() {
  const view = vi.fn().mockResolvedValue(ok({ chat: idle, options }))
  const send = vi.fn<(input: Send) => Promise<unknown>>()
  const choose = vi.fn()
  const draft = vi.fn<Window["desktop"]["session"]["draft"]>(async ({ body, revision }) =>
    ok({ revision: revision + 1, body }),
  )
  const listeners = new Set<(update: ChatUpdate) => void>()
  function onUpdate(listener: (update: ChatUpdate) => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function emit(update: ChatUpdate) {
    act(() => {
      for (const listener of listeners) listener(update)
    })
  }
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(700)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100)
  const history = vi.fn()
  const stop = vi.fn()
  const resolve = vi.fn()
  vi.stubGlobal("desktop", {
    chat: { view, send, choose, stop, resolve, onUpdate },
    session: { draft, history },
  })
  const props = {
    ko: true,
    connected: true,
    active,
    mode: "always-ask" as const,
    onPermission: vi.fn(),
    flush: createRef<() => Promise<unknown>>(),
  }
  return { props, send, draft, choose, view, emit, history, stop, resolve }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test("R07-AC1 다른 제공자의 같은 이름 모델과 만료된 호출을 현재 값으로 표시하지 않는다", async () => {
  const { props, emit } = setup()
  const live = vi.fn()
  const onMeter = vi.fn()
  const old = Promise.withResolvers<unknown>()
  const stats = {
    provider: "other",
    model: model.id,
    thinking: "low",
    input: 99,
    output: 11,
    context: null,
    agents: 0,
  }
  vi.stubGlobal("desktop", { ...window.desktop, usage: { live } })
  live.mockReturnValueOnce(old.promise).mockResolvedValueOnce(ok(stats))
  render(<SessionView {...props} onMeter={onMeter} />)
  await waitFor(() => expect(live).toHaveBeenCalledTimes(1))
  emit({ type: "state", chat: { ...idle, phase: "running", seq: 1, runId } })
  await waitFor(() => expect(live).toHaveBeenCalledTimes(2))
  await act(async () => old.resolve(ok({ ...stats, provider: model.provider })))
  expect(onMeter).toHaveBeenLastCalledWith({ generation: link.generation, value: null })
  emit({ type: "state", chat: { ...idle, phase: "unknown", seq: 2, warning: "disconnected" } })
  expect(onMeter).toHaveBeenLastCalledWith({ generation: link.generation, value: null })
  expect(live).toHaveBeenCalledTimes(2)
})
test("R08-AC2 의견 취소와 불명 응답 확인 모두 자동 전송하지 않고 현재 입력에 정확히 한 번만 붙인다", async () => {
  const { props, send, draft } = setup()
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true
    },
    close(this: HTMLDialogElement) {
      this.open = false
    },
  })
  const choose = createRef<(code: CodeSelection) => void>()
  const quote: CodeSelection = {
    source: { kind: "editor", handle: crypto.randomUUID(), path: "src/theme.ts", revision: 5 },
    range: {
      start: 2,
      end: 8,
      expected: "선택\n두 줄",
      startLine: 2,
      startColumn: 1,
      endLine: 3,
      endColumn: 4,
    },
  }
  const input = "지켜야 할 글"
  const added = `${input}\n\nsrc/theme.ts:2:1–3:4\n\`\`\`\n선택\r\n두 줄\n\`\`\`\n줄을 맞춰 주세요.`
  const selection = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: { code: "cancelled" } })
    .mockRejectedValueOnce(new Error("disconnected"))
    .mockResolvedValueOnce({ ok: false, error: { code: "conflict" } })
    .mockResolvedValueOnce(
      ok({
        status: "appended",
        attachmentId: crypto.randomUUID(),
        draft: { revision: 3, body: added },
      }),
    )
  vi.stubGlobal("desktop", { ...window.desktop, files: { selection } })
  try {
    render(
      <SessionView
        {...props}
        active={{ ...active, draft: { revision: 2, body: input } }}
        comment={choose}
      />,
    )
    await screen.findByRole("combobox", { name: "모델" })
    const message = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "메시지" })
    act(() => choose.current?.(quote))
    const review = () => screen.getByRole("button", { name: "초안 검토" })
    const note = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "수정 요청" })
    expect(screen.getByText("src/theme.ts:2:1–3:4")).toBeTruthy()
    fireEvent.change(note, { target: { value: "줄을 맞춰 주세요." } })
    fireEvent.compositionStart(note)
    fireEvent.click(review())
    expect(selection).not.toHaveBeenCalled()
    fireEvent.compositionEnd(note)
    fireEvent.click(review())
    await screen.findByText(/추가하지 않았습니다/)
    expect(note.value).toBe("줄을 맞춰 주세요.")
    expect(message.value).toBe(input)
    fireEvent.click(review())
    const check = await screen.findByRole("button", { name: "저장 상태 확인" })
    const pending = screen.getByRole<HTMLDialogElement>("dialog", { name: "코드에 의견 달기" })
    fireEvent(pending, new Event("cancel", { cancelable: true }))
    expect(pending.open).toBe(true)
    expect(message.readOnly).toBe(true)
    expect(note.readOnly).toBe(true)
    fireEvent.click(check)
    await screen.findByText(/저장된 초안과 일치하지 않습니다/)
    expect(note.readOnly).toBe(true)
    expect(note.value).toBe("줄을 맞춰 주세요.")
    expect(message.value).toBe(input)
    expect(message.readOnly).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "저장 상태 확인" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(message.value).toBe(added.replace("\r\n", "\n"))
    expect(await props.flush.current?.()).toEqual({ revision: 3, body: added })
    expect(selection.mock.calls.map(([request]) => request.action)).toEqual([
      "append",
      "append",
      "check",
      "check",
    ])
    expect(selection.mock.calls[2]?.[0].operation).toBe(selection.mock.calls[1]?.[0].operation)
    expect(selection.mock.calls[3]?.[0]).toEqual(selection.mock.calls[2]?.[0])
    expect(send).not.toHaveBeenCalled()
    expect(draft).not.toHaveBeenCalled()
  } finally {
    cleanup()
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal")
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close")
  }
})
test("R04-AC1 한글 입력을 접수할 때까지 기다렸다가 새 편집만 저장한 뒤 전환한다", async () => {
  const { props, send, draft } = setup()
  const reply = Promise.withResolvers<unknown>()
  send.mockReturnValueOnce(reply.promise)
  const page = render(<SessionView {...props} />)
  const input = screen.getByRole("textbox", { name: "메시지" })
  await screen.findByRole("combobox", { name: "모델" })
  fireEvent.compositionStart(input)
  fireEvent.change(input, { target: { value: "첫 질문\n한글" } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  fireEvent.compositionEnd(input)
  expect(send).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: "Enter" })
  fireEvent.keyDown(input, { key: "Enter" })
  fireEvent.change(input, { target: { value: "다음 입력" } })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(send.mock.calls[0]?.[0]).toStrictEqual({
    ...link,
    mode: "always-ask",
    model,
    thinking: "low",
    revision: 3,
    body: "첫 질문\n한글",
    kind: "prompt",
  })
  const saved = props.flush.current?.()
  await act(async () => {
    reply.resolve(ok({ runId, draft: { body: "", revision: 4 } }))
    await expect(saved).resolves.toEqual({ body: "다음 입력", revision: 5 })
  })
  expect(draft).toHaveBeenLastCalledWith({ ...scope, body: "다음 입력", revision: 4 })
  expect(input).toHaveProperty("value", "다음 입력")
  page.unmount()
  expect(props.flush.current).toBeNull()
})

test("R04-AC4·6 거절된 추론 변경과 전송을 구별하고 입력과 적용값을 보존한다", async () => {
  const { props, choose, send } = setup()
  choose.mockResolvedValue({ ok: false, error: { code: "unsupported" } })
  send.mockResolvedValue({ ok: false, error: { code: "denied", messageKey: "DO_NOT_SHOW" } })
  render(<SessionView {...props} />)
  const reasoning = await screen.findByRole("combobox", { name: "추론 수준" })
  fireEvent.change(reasoning, { target: { value: "high" } })
  expect((await screen.findByRole("alert")).textContent).toMatch(/모델·추론 변경/)
  expect(reasoning).toHaveProperty("value", "low")
  const input = screen.getByRole("textbox", { name: "메시지" })
  fireEvent.change(input, { target: { value: "/숨은 명령" } })
  const sendButton = screen.getByRole("button", { name: "전송" })
  fireEvent.click(sendButton)
  const refusal = await screen.findByRole("alert")
  expect(refusal.textContent).toMatch(/전송 거절/)
  expect(refusal.textContent).not.toContain("DO_NOT_SHOW")
  expect(input).toHaveProperty("value", "/숨은 명령")
  expect(sendButton).toHaveProperty("disabled", false)
  fireEvent.change(input, { target: { value: "수정한 문장" } })
  fireEvent.click(sendButton)
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  expect(send.mock.calls[1]?.[0]).toMatchObject({
    body: "수정한 문장",
    thinking: "low",
    revision: 4,
  })
})

const running: ChatState = {
  ...idle,
  phase: "running",
  seq: 1,
  runId,
  messages: [{ role: "user", text: "본문" }],
  stream: "안",
}
test("R03-AC4·R04-AC5 현재 세대의 중복 없는 델타만 합치고 빈 순번은 다시 조회한다", async () => {
  const { props, view, emit } = setup()
  const page = render(<SessionView key={props.active.generation} {...props} />)
  await screen.findByRole("combobox", { name: "모델" })
  emit({ type: "state", chat: running })
  await act(() => vi.dynamicImportSettled())
  await screen.findByText("본문")
  const delta = { type: "delta" as const, ...link, runId, seq: 2, delta: "녕" }
  emit({ ...delta, generation: crypto.randomUUID(), delta: "다른 세대" })
  emit({ ...delta, workspaceId: crypto.randomUUID(), delta: "다른 작업 위치" })
  emit(delta)
  emit(delta)
  emit({ type: "state", chat: idle })
  expect(screen.getByText("안녕")).toBeTruthy()
  expect(view).toHaveBeenCalledTimes(1)
  const missed = Promise.withResolvers<unknown>()
  view.mockReturnValueOnce(missed.promise)
  emit({ ...delta, seq: 4, delta: "요" })
  expect(screen.queryByText("안녕요")).toBeNull()
  expect(view).toHaveBeenLastCalledWith(link)
  expect(view).toHaveBeenCalledTimes(2)
  await act(async () => {
    missed.resolve(ok({ chat: { ...running, seq: 4, stream: "안녕하세요" }, options }))
  })
  expect(screen.getByText("안녕하세요")).toBeTruthy()
  const delayed = Promise.withResolvers<unknown>()
  view.mockReturnValueOnce(delayed.promise)
  emit({ ...delta, seq: 6, delta: "누락" })
  emit({ type: "state", chat: { ...running, seq: 7, stream: "최근 응답" } })
  await act(async () => {
    delayed.resolve(ok({ chat: { ...running, seq: 6 }, options: { ...options, thinking: "high" } }))
  })
  expect(screen.getByText("최근 응답")).toBeTruthy()
  expect(screen.getByRole("combobox", { name: "추론 수준" })).toHaveProperty("value", "low")
  const generation = crypto.randomUUID()
  view.mockResolvedValue(ok({ chat: { ...idle, generation }, options }))
  page.rerender(<SessionView key={generation} {...props} active={{ ...active, generation }} />)
  await screen.findByRole("combobox", { name: "모델" })
  emit({ ...delta, seq: 8 })
  expect(screen.queryByRole("article")).toBeNull()
})

test("R04-AC5 원본을 기다리는 동안 완료 답변이 사라지거나 두 번 보이지 않는다", async () => {
  const { props, view, emit, history } = setup()
  const final = [...running.messages, { role: "assistant" as const, text: "답변 첫 조각" }]
  const reload = Promise.withResolvers<unknown>()
  history.mockReturnValueOnce(reload.promise)
  view.mockResolvedValueOnce(
    ok({ chat: { ...running, messages: final, stream: undefined }, options }),
  )
  const onTurnEnd = vi.fn()
  render(<SessionView {...props} onTurnEnd={onTurnEnd} />)
  await screen.findByText("답변 첫 조각")
  const done = { ...idle, seq: 2, phase: "completed" as const }
  emit({ type: "state", chat: done })
  expect(screen.getByText("완료")).toBeTruthy()
  expect(screen.getAllByText("답변 첫 조각")).toHaveLength(1)
  emit({ type: "state", chat: { ...done, seq: 3 } })
  expect(screen.getAllByText("답변 첫 조각")).toHaveLength(1)
  expect(onTurnEnd).not.toHaveBeenCalled()
  await act(async () =>
    reload.resolve(
      ok({ messages: [...final, { role: "user", text: "원본 이력" }], totalMessages: 3 }),
    ),
  )
  await screen.findByText("원본 이력")
  expect(screen.getAllByText("답변 첫 조각")).toHaveLength(1)
  emit({ type: "state", chat: { ...done, seq: 4 } })
  expect(onTurnEnd).toHaveBeenCalledTimes(1)
})

test("R04-AC1·5 완료한 순간부터 이력을 읽는 동안 다음 전송을 잠그고 초안을 유지한다", async () => {
  const { props, view, emit, history, send } = setup()
  const reload = Promise.withResolvers<unknown>()
  history.mockReturnValueOnce(reload.promise)
  view.mockResolvedValueOnce(ok({ chat: running, options }))
  const enabled: boolean[] = []
  render(
    <Profiler
      id="입력"
      onRender={() => {
        const button = screen.queryByRole<HTMLButtonElement>("button", { name: "전송" })
        if (button) enabled.push(!button.disabled)
      }}
    >
      <SessionView {...props} />
    </Profiler>,
  )
  const input = screen.getByRole("textbox", { name: "메시지" })
  await screen.findByRole("button", { name: "중단" })
  const body = "질문 답변 다음에 보낼 문장"
  fireEvent.change(input, { target: { value: body } })
  enabled.length = 0
  emit({ type: "state", chat: { ...idle, seq: 2, phase: "completed" } })
  expect(enabled).toContain(false)
  expect(enabled).not.toContain(true)
  fireEvent.keyDown(input, { key: "Enter" })
  await act(async () => reload.resolve(ok({ messages: running.messages, totalMessages: 1 })))
  expect(input).toHaveProperty("value", body)
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByRole("button", { name: "전송" })).toHaveProperty("disabled", false)
  send.mockResolvedValueOnce(ok({ draft: { body: "", revision: 4 }, runId: crypto.randomUUID() }))
  fireEvent.keyDown(input, { key: "Enter" })
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ body, kind: "prompt" }))
})
test("R04-AC1·4 모델 확인 전의 Enter는 보류 전송이 아니라 초안으로 남긴다", async () => {
  const { props, view, send } = setup()
  const ready = Promise.withResolvers<unknown>()
  view.mockReturnValueOnce(ready.promise)
  render(<SessionView {...props} />)
  const input = screen.getByRole("textbox", { name: "메시지" })
  fireEvent.change(input, { target: { value: "첫 질문" } })
  fireEvent.keyDown(input, { key: "Enter" })
  expect(screen.getByRole("status").textContent).toContain("연결과 모델 확인 중")
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByRole("button", { name: "전송" })).toHaveProperty("disabled", true)
  await act(async () => ready.resolve(ok({ chat: idle, options })))
  await screen.findByRole("combobox", { name: "모델" })
  expect(input).toHaveProperty("value", "첫 질문")
  expect(send).not.toHaveBeenCalled()
  expect(screen.getByRole("button", { name: "전송" })).toHaveProperty("disabled", false)
})
test("R03-AC8 실행 중 이력을 보존하고 중단 뒤 원본 첫 페이지부터 다시 읽어 다음 턴에 한 번만 붙인다", async () => {
  const { props, view, emit, history } = setup()
  const old = { role: "user" as const, text: "이전 대화" }
  const original = { messages: [old], nextCursor: "첫 커서", totalMessages: 2 }
  history.mockResolvedValueOnce({ ok: false, error: { code: "busy" } })
  view.mockResolvedValue(ok({ chat: running, options }))
  render(<SessionView {...props} active={{ ...active, history: original }} />)
  await screen.findByText("안")
  expect(screen.getByText("이전 대화")).toBeTruthy()
  history
    .mockResolvedValueOnce(ok({ ...original, nextCursor: "예전 커서" }))
    .mockResolvedValueOnce({ ok: false, error: { code: "stale" } })
    .mockResolvedValueOnce(
      ok({ messages: [old, ...running.messages], totalMessages: 3, nextCursor: "바뀐 커서" }),
    )
    .mockResolvedValueOnce(
      ok({ messages: [{ role: "assistant", stopped: true, text: "실제 일부" }], totalMessages: 3 }),
    )
  const aborted = { ...idle, seq: 2, phase: "aborted" as const, runId }
  emit({ type: "state", chat: aborted })
  await screen.findByText("실제 일부")
  expect(screen.queryByText("안")).toBeNull()
  expect(screen.getAllByText("이전 대화")).toHaveLength(1)
  expect(screen.getAllByText("본문")).toHaveLength(1)
  emit({ type: "state", chat: { ...aborted, seq: 3 } })
  expect(history.mock.calls).toStrictEqual([
    [{ ...link, cursor: "첫 커서" }],
    [link],
    [{ ...link, cursor: "예전 커서" }],
    [link],
    [{ ...link, cursor: "바뀐 커서" }],
  ])
  emit({
    type: "state",
    chat: { ...running, seq: 4, runId: crypto.randomUUID(), stream: "다음 답변" },
  })
  expect(screen.getAllByText("본문")).toHaveLength(2)
  expect(screen.getAllByText("실제 일부")).toHaveLength(1)
  expect(screen.getByText("다음 답변")).toBeTruthy()
})

test("R03-AC8 새 이력까지 만료되면 마지막 대화와 초안을 유지하고 사용자가 다시 읽을 수 있다", async () => {
  const { props, view, history, send } = setup()
  const page = (text: string, nextCursor?: string) => ({
    messages: [{ role: "user" as const, text }],
    totalMessages: nextCursor ? 2 : 1,
    nextCursor,
  })
  const stale = { ok: false, error: { code: "stale" } }
  view.mockResolvedValueOnce(ok({ chat: { ...idle, phase: "completed", seq: 2, runId }, options }))
  history
    .mockResolvedValueOnce(ok(page("처음 읽던 기록", "first")))
    .mockResolvedValueOnce(stale)
    .mockResolvedValueOnce(ok(page("두 번째 기록", "second")))
    .mockResolvedValueOnce(stale)
    .mockResolvedValueOnce(ok(page("새로 확인한 기록")))
  const draft = { body: "다음 질문", revision: 2 }
  const onTurnEnd = vi.fn()
  render(
    <SessionView
      {...props}
      onTurnEnd={onTurnEnd}
      active={{ ...active, draft, history: page("표시 중인 대화") }}
    />,
  )
  const retry = await screen.findByRole("button", { name: "작업 후 이력 다시 읽기" })
  await screen.findByText("표시 중인 대화")
  expect(screen.queryByText(/처음 읽던 기록|두 번째 기록|새로 확인한 기록/)).toBeNull()
  expect(screen.getByRole("button", { name: "전송" })).toHaveProperty("disabled", false)
  const input = screen.getByRole("textbox", { name: "메시지" })
  expect(input).toHaveProperty("value", draft.body)
  fireEvent.click(retry)
  await screen.findByText("새로 확인한 기록")
  expect(screen.queryByText("표시 중인 대화")).toBeNull()
  expect(onTurnEnd).not.toHaveBeenCalled()
  expect(history).toHaveBeenLastCalledWith(link)
  expect(input).toHaveProperty("value", draft.body)
  expect(send).not.toHaveBeenCalled()
})

test("R04-AC6 전송 응답이 끊기면 원문을 남기고 상태 확인 전 재전송을 차단한다", async () => {
  const { props, send, view } = setup()
  send.mockRejectedValueOnce(new Error("private diagnostic"))
  render(<SessionView {...props} />)
  await screen.findByRole("combobox", { name: "모델" })
  const input = screen.getByRole("textbox", { name: "메시지" })
  fireEvent.change(input, { target: { value: "전달이 불명확한 입력" } })
  fireEvent.keyDown(input, { key: "Enter" })
  await screen.findByText(/전송 미확인/)
  expect(screen.queryByText(/private diagnostic/)).toBeNull()
  expect(screen.getByRole("button", { name: "전송" })).toHaveProperty("disabled", true)
  fireEvent.keyDown(input, { key: "Enter" })
  view.mockResolvedValueOnce(ok({ chat: running, options }))
  fireEvent.click(screen.getByRole("button", { name: "다시 확인" }))
  await screen.findByRole("button", { name: "중단" })
  expect(send).toHaveBeenCalledTimes(1)
  expect(input).toHaveProperty("value", "전달이 불명확한 입력")
})

test("R04-AC7 초안 저장 중 원래 작업이 끝나면 뒤늦은 후속 요청을 다음 턴에 보내지 않는다", async () => {
  const { props, draft, view, emit, history, send } = setup()
  const save = Promise.withResolvers<{ requestId: string; ok: true; data: Draft }>()
  draft.mockReturnValueOnce(save.promise)
  view.mockResolvedValueOnce(ok({ chat: running, options }))
  history.mockResolvedValue(ok({ messages: running.messages, totalMessages: 1 }))
  render(<SessionView {...props} />)
  const input = screen.getByRole("textbox", { name: "메시지" })
  await screen.findByRole("button", { name: "후속 요청" })
  const body = "이 실행의 후속 요청"
  fireEvent.change(input, { target: { value: body } })
  fireEvent.keyDown(input, { key: "Enter" })
  emit({ type: "state", chat: { ...idle, seq: 2, phase: "completed", runId } })
  await act(async () => {
    save.resolve(ok({ body, revision: 3 }))
    await props.flush.current?.()
  })
  expect(send).not.toHaveBeenCalled()
  expect(input).toHaveProperty("value", body)
  expect(screen.getByRole("alert").textContent).toContain("작업")
})

test("R04-AC6·7 중단 요청과 결과를 구분하고 회수한 항목은 사용자가 가져올 때만 입력한다", async () => {
  const { props, view, stop, emit, history, resolve, send } = setup()
  const held = {
    id: crypto.randomUUID(),
    runId,
    body: "회수할 문장",
    kind: "steer",
    reason: "returned",
  } as const
  const stopping = Promise.withResolvers<unknown>()
  const take = Promise.withResolvers<unknown>()
  view.mockResolvedValue(ok({ chat: running, options }))
  stop.mockReturnValueOnce(stopping.promise)
  history.mockResolvedValue(ok({ messages: running.messages, totalMessages: 1 }))
  resolve.mockReturnValueOnce(take.promise)
  render(<SessionView {...props} />)
  fireEvent.click(await screen.findByRole("button", { name: "중단" }))
  expect(screen.getByRole("status").textContent).toBe("중단 요청 중")
  expect(stop).toHaveBeenCalledWith({ ...link, runId })
  const aborted = { ...idle, runId, seq: 3, phase: "aborted" as const, held: [held] }
  emit({ type: "state", chat: { ...running, seq: 2, phase: "stopping" } })
  emit({ type: "state", chat: aborted })
  await act(async () => {
    stopping.resolve(ok({ ...running, seq: 2, phase: "stopping" }))
  })
  expect(screen.getByRole("status").textContent).toBe("중단됨")
  const input = screen.getByRole("textbox", { name: "메시지" })
  expect(input).toHaveProperty("value", "")
  fireEvent.click(screen.getByRole("button", { name: "입력창으로 가져오기" }))
  expect(input).toHaveProperty("readOnly", true)
  await waitFor(() =>
    expect(resolve).toHaveBeenCalledWith({ ...link, id: held.id, action: "take", revision: 2 }),
  )
  await act(async () => {
    take.resolve(
      ok({ chat: { ...aborted, seq: 4, held: [] }, draft: { body: held.body, revision: 3 } }),
    )
  })
  expect(input).toHaveProperty("readOnly", false)
  expect(input).toHaveProperty("value", held.body)
  expect(screen.queryByRole("list", { name: "보관된 입력" })).toBeNull()
  expect(send).not.toHaveBeenCalled()
})

test("R05-AC6 대화 확인 중·꺼짐·경고·연결 종료 때 이전 할 일을 빈 목록으로 오인하지 않는다", async () => {
  const { props, emit, view } = setup()
  const ready = Promise.withResolvers<unknown>()
  view.mockReturnValueOnce(ready.promise)
  const panel = document.createElement("div")
  const current = (connected: boolean) => (
    <SessionView {...props} connected={connected} todoTarget={panel} />
  )
  const { rerender } = render(current(true))
  expect(panel.textContent).toContain("할 일 확인 중")
  await act(async () => ready.resolve(ok({ chat: idle, options })))
  expect(panel.textContent).toContain("도구가 꺼져")
  emit({ type: "state", chat: { ...idle, seq: 1, warning: "unsupported" } })
  expect(panel.textContent).toContain("할 일을 확인하지 못했습니다")
  const tools: NonNullable<ChatState["tools"]> = {
    mode: "plan",
    requests: [],
    calls: [],
    remembered: false,
    todos: [{ name: "준비", tasks: [{ content: "폴더 확인", status: "in_progress" }] }],
  }
  emit({ type: "state", chat: { ...idle, seq: 2, tools } })
  expect(panel.textContent).toContain("폴더 확인")
  emit({ type: "state", chat: { ...idle, seq: 3, tools, warning: "unsupported" } })
  expect(panel.textContent).toContain("마지막으로 확인한")
  expect(panel.textContent).toContain("폴더 확인")
  emit({ type: "state", chat: { ...idle, seq: 4, tools, warning: "timeout" } })
  expect(panel.textContent).toContain("연결")
  expect(panel.textContent).not.toContain("폴더 확인")
  emit({ type: "state", chat: { ...idle, seq: 5, tools } })
  rerender(current(false))
  expect(panel.textContent).toContain("연결")
  expect(panel.textContent).not.toContain("폴더 확인")
  expect(view).toHaveBeenCalledTimes(1)
})
