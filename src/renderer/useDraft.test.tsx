// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import type { z } from "zod"
import type { Draft } from "../shared/chat"
import type { CodeFeedback, filesApi } from "../shared/files"
import type { sessionApi } from "../shared/session"
import { useDraft } from "./useDraft"

const scope = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
}
const generation = crypto.randomUUID()
const empty = { revision: 0, body: "" }
const feedback: CodeFeedback = {
  source: { kind: "editor", path: "a.ts", handle: crypto.randomUUID(), revision: 3 },
  range: {
    start: 0,
    end: 3,
    expected: "a\nb",
    startLine: 1,
    startColumn: 1,
    endLine: 2,
    endColumn: 2,
  },
  comment: "검토해 주세요",
}
const original = { revision: 4, body: "기존 입력 " }
const attached = {
  revision: 5,
  body: "기존 입력 \n\na.ts:1:1–2:2\n```\na\r\nb\n```\n검토해 주세요",
}
type Selection = Window["desktop"]["files"]["selection"]
type SelectionReply = z.output<typeof filesApi.selection.response>
function appended(draft = attached): SelectionReply {
  return {
    requestId: crypto.randomUUID(),
    ok: true,
    data: { status: "appended", attachmentId: crypto.randomUUID(), draft },
  }
}

type Save = Window["desktop"]["session"]["draft"]
type Reply = z.output<typeof sessionApi.draft.response>
function saved(revision: number, body: string): Reply {
  return { requestId: crypto.randomUUID(), ok: true, data: { revision, body } }
}

function setup(initial: Draft = empty) {
  const save = vi.fn<Save>()
  const selection = vi.fn<Selection>()
  vi.stubGlobal("desktop", { session: { draft: save }, files: { selection } })
  const hook = renderHook((props) => useDraft(props.scope, props.generation, props.initial), {
    initialProps: { scope, generation, initial },
  })
  return { ...hook, save, selection }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test("R08-AC2 입력 저장을 기다려 의견을 한 번만 붙이고 확정된 버전부터 다시 편집한다", async () => {
  const { result, save, selection } = setup({ revision: 3, body: "" })
  const writing = Promise.withResolvers<Reply>()
  save.mockReturnValueOnce(writing.promise).mockResolvedValueOnce(saved(6, "수정"))
  selection.mockResolvedValueOnce(appended())
  await act(async () => {
    result.current.change(original.body)
    const adding = result.current.addComment(feedback)
    await expect(result.current.reserve()).rejects.toThrow("busy")
    expect(selection).not.toHaveBeenCalled()
    writing.resolve(saved(4, original.body))
    await adding
  })
  expect(selection.mock.calls).toEqual([
    [
      {
        action: "append",
        link: { ...scope, generation },
        operation: expect.any(String),
        revision: 4,
        ...feedback,
      },
    ],
  ])
  expect(result.current.body).toBe(attached.body)
  expect(result.current.commentState).toBeUndefined()
  await expect(result.current.flush()).resolves.toEqual(attached)
  expect(save).toHaveBeenCalledTimes(1)
  act(() => result.current.change("수정"))
  await expect(result.current.flush()).resolves.toEqual({ revision: 6, body: "수정" })
  expect(save).toHaveBeenLastCalledWith({ ...scope, revision: 5, body: "수정" })
})

test.each(["cancelled", "disconnected", "timeout"] as const)(
  "R08-AC2 승인 중 저장 전 거절(%s)이 확인되면 원래 입력의 편집과 전환을 다시 허용한다",
  async (code) => {
    const { result, selection, save } = setup(original)
    const consent = Promise.withResolvers<SelectionReply>()
    selection.mockReturnValueOnce(consent.promise)
    const editor = result.current
    let adding!: Promise<void>
    await act(async () => {
      adding = editor.addComment(feedback)
      await expect(editor.reserve()).rejects.toThrow("busy")
      await expect(editor.addComment(feedback)).rejects.toThrow("busy")
      await expect(editor.handoff()).rejects.toThrow("busy")
    })
    expect(result.current.commentState).toBe("pending")
    act(() => editor.change("늦은 입력"))
    expect(result.current.body).toBe(original.body)
    await expect(editor.flush()).rejects.toThrow("busy")
    await act(async () => {
      consent.resolve({
        requestId: crypto.randomUUID(),
        ok: false,
        error: { code, messageKey: code, retryable: code !== "cancelled" },
      })
      await expect(adding).rejects.toThrow(code)
    })
    expect(result.current.commentState).toBeUndefined()
    await expect(editor.handoff()).resolves.toEqual({ ...scope, generation, revision: 4 })
    expect(selection).toHaveBeenCalledTimes(1)
    expect(save).not.toHaveBeenCalled()
    save.mockResolvedValueOnce(saved(5, "새 입력"))
    act(() => editor.change("새 입력"))
    await expect(editor.flush()).resolves.toEqual({ body: "새 입력", revision: 5 })
  },
)

test("R08-AC2 응답이 끊기면 같은 시도의 읽기 확인만 허용하고 정확한 확정까지 잠근다", async () => {
  const { result, selection, save } = setup(original)
  const editor = result.current
  const checking = Promise.withResolvers<SelectionReply>()
  selection
    .mockRejectedValueOnce(new Error("연결 예외 원문"))
    .mockResolvedValueOnce(appended({ ...attached, revision: 6 }))
    .mockResolvedValueOnce(appended({ ...attached, body: `${attached.body}!` }))
    .mockReturnValueOnce(checking.promise)
  const input = structuredClone(feedback)
  await act(async () => {
    const adding = editor.addComment(input)
    input.comment = "다른 의견"
    input.range.expected = "다른 구간"
    await expect(adding).rejects.toThrow("disconnected")
  })
  expect(result.current.commentState).toBe("uncertain")
  act(() => editor.change("덮어쓰기"))
  await expect(editor.flush()).rejects.toThrow("busy")
  await expect(editor.handoff()).rejects.toThrow("busy")
  await expect(editor.addComment(feedback)).rejects.toThrow("busy")
  await expect(editor.reserve()).rejects.toThrow("busy")
  await act(async () => {
    await expect(editor.checkComment()).rejects.toThrow("stale")
    await expect(editor.checkComment()).rejects.toThrow("stale")
  })
  expect(result.current.body).toBe(original.body)
  expect(result.current.commentState).toBe("uncertain")
  await act(async () => {
    const check = editor.checkComment()
    await expect(editor.checkComment()).rejects.toThrow("busy")
    checking.resolve(appended())
    await expect(check).resolves.toBe("appended")
  })
  const attempt = {
    link: { ...scope, generation },
    revision: 4,
    operation: selection.mock.calls[0]?.[0].operation,
  }
  const check = [{ ...attempt, action: "check" }]
  expect(selection.mock.calls).toEqual([
    [{ ...attempt, action: "append", ...feedback }],
    check,
    check,
    check,
  ])
  expect(result.current.commentState).toBeUndefined()
  expect(result.current.body).toBe(attached.body)
  await expect(editor.flush()).resolves.toEqual(attached)
  expect(save).not.toHaveBeenCalled()
})

test("R08-AC2 저장 오류나 예상 밖의 응답은 읽기 확인에서 미변경이 입증되어야 풀린다", async () => {
  const { result, selection, save } = setup(original)
  const unchanged: SelectionReply = {
    requestId: crypto.randomUUID(),
    ok: true,
    data: { status: "unchanged" },
  }
  const editor = result.current
  for (const reply of [
    {
      requestId: crypto.randomUUID(),
      ok: false,
      error: { code: "io", messageKey: "io", retryable: true },
    },
    unchanged,
    appended({ ...attached, body: attached.body.replace("기존 입력 ", "기존 입력") }),
  ] satisfies SelectionReply[]) {
    selection
      .mockResolvedValueOnce(reply)
      .mockResolvedValueOnce({
        requestId: crypto.randomUUID(),
        ok: false,
        error: { code: "conflict", messageKey: "conflict", retryable: false },
      })
      .mockResolvedValueOnce(unchanged)
    await act(async () => {
      await expect(editor.addComment(feedback)).rejects.toThrow(reply.ok ? "stale" : "io")
    })
    expect(result.current.commentState).toBe("uncertain")
    await act(async () => {
      await expect(editor.checkComment()).rejects.toThrow("conflict")
      await expect(editor.flush()).rejects.toThrow("busy")
      await expect(editor.checkComment()).resolves.toBe("unchanged")
    })
    expect(result.current.commentState).toBeUndefined()
    await expect(editor.flush()).resolves.toEqual(original)
    await expect(editor.checkComment()).rejects.toThrow("busy")
  }
  expect(save).not.toHaveBeenCalled()
})

test("R08-AC2 조합·인계·전송 중이거나 기존 저장이 실패했다면 의견 추가로 재저장하지 않는다", async () => {
  const { result, selection, save } = setup(original)
  const editor = result.current
  editor.composition(true)
  await expect(editor.addComment(feedback)).rejects.toThrow("busy")
  editor.composition(false)
  const handingOff = editor.handoff()
  const adding = editor.addComment(feedback)
  await expect(handingOff).resolves.toEqual({ ...scope, generation, revision: 4 })
  await expect(adding).rejects.toThrow("busy")
  const sent = await editor.reserve()
  await expect(editor.addComment(feedback)).rejects.toThrow("busy")
  editor.reject(sent)
  save.mockRejectedValueOnce(new Error("io"))
  await act(async () => {
    editor.change("저장 실패한 입력")
    await expect(editor.flush()).rejects.toThrow("io")
    await expect(editor.addComment(feedback)).rejects.toThrow("io")
  })
  expect(result.current.body).toBe("저장 실패한 입력")
  expect(result.current.commentState).toBeUndefined()
  expect(save).toHaveBeenCalledTimes(1)
  expect(selection).not.toHaveBeenCalled()
})

test("R08-AC2 이전 저장 중 늦은 편집이나 조합이 끼어들면 잠근 본문을 지키고 확인 요청을 멈춘다", async () => {
  const { result, selection, save } = setup({ revision: 3, body: "" })
  const writing = Promise.withResolvers<Reply>()
  save.mockReturnValueOnce(writing.promise)
  const editor = result.current
  await act(async () => {
    editor.change(original.body)
    const closing = editor.flush()
    const adding = editor.addComment(feedback)
    editor.change("입력 충돌")
    await expect(editor.flush()).rejects.toThrow("busy")
    writing.resolve(saved(4, original.body))
    await expect(closing).rejects.toThrow("busy")
    await expect(adding).rejects.toThrow("busy")
    const retry = editor.addComment(feedback)
    editor.composition(true)
    editor.composition(false)
    await expect(retry).rejects.toThrow("busy")
  })
  expect(result.current.body).toBe(original.body)
  expect(result.current.commentState).toBeUndefined()
  await expect(editor.flush()).resolves.toEqual(original)
  expect(save).toHaveBeenCalledTimes(1)
  expect(selection).not.toHaveBeenCalled()
})

test("R08-AC2 요청 검사에서 거절된 의견은 미확정 쓰기로 남기지 않는다", async () => {
  const { result, selection, save } = setup(original)
  selection.mockRejectedValueOnce(new Error("invalid"))
  await act(async () => {
    await expect(result.current.addComment({ ...feedback, comment: " " })).rejects.toThrow(
      "invalid",
    )
  })
  expect(result.current.commentState).toBeUndefined()
  await expect(result.current.flush()).resolves.toEqual(original)
  expect(save).not.toHaveBeenCalled()
})

test("R05-AC5 계획의 임시 초안과 접수로 두 버전이 지나도 검토 중 새로 쓴 입력을 덮지 않는다", async () => {
  const { result, save } = setup({ body: "", revision: 2 })
  save.mockResolvedValueOnce(saved(5, "다음 입력"))
  const prior = await result.current.reserve()
  act(() => result.current.change("다음 입력"))
  act(() => result.current.ack(prior, { revision: 4, body: "" }, "plan"))
  await act(async () =>
    expect(result.current.flush()).resolves.toEqual({ revision: 5, body: "다음 입력" }),
  )
  expect(save).toHaveBeenCalledWith({ ...scope, revision: 4, body: "다음 입력" })
})
test("R14-AC3 저장 응답 대기 중 입력이나 조합이 바뀌면 재시작 인계만 취소하고 최신 초안은 남긴다", async () => {
  const { result, save } = setup()
  const first = Promise.withResolvers<Reply>()
  save.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved(2, "가나"))
  act(() => result.current.change("가"))
  const handoff = result.current.handoff()
  act(() => result.current.change("가나"))
  first.resolve(saved(1, "가"))
  await expect(handoff).rejects.toThrow("busy")
  await expect(result.current.flush()).resolves.toEqual({ body: "가나", revision: 2 })
  result.current.composition(true)
  await expect(result.current.handoff()).rejects.toThrow("busy")
  result.current.composition(false)
  const sent = await result.current.reserve()
  await expect(result.current.handoff()).rejects.toThrow("busy")
  act(() => result.current.reject(sent))
  await expect(result.current.handoff()).resolves.toEqual({ ...scope, generation, revision: 2 })
})
test("R14-AC3 한글 조합 중 저장 응답을 기다리고 최신 본문을 이어 저장한 뒤 전환한다", async () => {
  const { result, save } = setup()
  const first = Promise.withResolvers<Reply>()
  const body = "한글\n  다음 줄 "
  save.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved(2, body))
  act(() => {
    result.current.change("ㅎ")
    result.current.change("한")
    result.current.change(body)
  })
  const switching = result.current.flush()
  expect(result.current.body).toBe(body)
  expect(save.mock.calls).toEqual([[{ ...scope, revision: 0, body: "ㅎ" }]])
  first.resolve(saved(1, "ㅎ"))
  await expect(switching).resolves.toEqual({ revision: 2, body })
  expect(save).toHaveBeenLastCalledWith({ ...scope, revision: 1, body })
  expect(save).toHaveBeenCalledTimes(2)
})

test("R14-AC2 저장 실패 시 종료를 거절하고 이전 버전으로 최신 편집을 다시 저장한다", async () => {
  const { result, save } = setup({ revision: 4, body: "저장본" })
  save
    .mockResolvedValueOnce({
      requestId: crypto.randomUUID(),
      ok: false,
      error: { code: "io", messageKey: "io", retryable: true },
    })
    .mockResolvedValueOnce(saved(5, "최근 입력"))
  await act(async () => {
    result.current.change("처음 입력")
    result.current.change("최근 입력")
    await expect(result.current.flush()).rejects.toThrow("io")
  })
  expect(result.current.body).toBe("최근 입력")
  expect(result.current.error).toBe("io")
  expect(save).toHaveBeenCalledTimes(1)
  await act(async () => {
    await expect(result.current.flush()).resolves.toEqual({ revision: 5, body: "최근 입력" })
  })
  expect(save).toHaveBeenLastCalledWith({ ...scope, revision: 4, body: "최근 입력" })
  expect(result.current.error).toBeUndefined()
})

test("R04-AC6 전송을 누른 순간의 본문만 예약하고 접수 후 새 편집 저장까지 종료를 보류한다", async () => {
  const { result, save } = setup()
  const first = Promise.withResolvers<Reply>()
  const last = Promise.withResolvers<Reply>()
  save
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(saved(2, "보낼 입력"))
    .mockReturnValueOnce(last.promise)
  act(() => {
    result.current.change("보")
    result.current.change("보낼 입력")
  })
  const sending = result.current.reserve()
  const closed = vi.fn()
  const closing = result.current.flush().then(closed)
  act(() => result.current.change("다음 질문"))
  first.resolve(saved(1, "보"))
  const sent = await sending
  expect(sent).toEqual({ revision: 2, body: "보낼 입력" })
  expect(save).toHaveBeenLastCalledWith({ ...scope, revision: 1, body: "보낼 입력" })
  expect(result.current.body).toBe("다음 질문")
  await expect(result.current.reserve()).rejects.toThrow("busy")
  expect(closed).not.toHaveBeenCalled()
  await act(async () => result.current.ack(sent, { revision: 3, body: "" }))
  expect(result.current.body).toBe("다음 질문")
  expect(save).toHaveBeenLastCalledWith({ ...scope, revision: 3, body: "다음 질문" })
  expect(closed).not.toHaveBeenCalled()
  last.resolve(saved(4, "다음 질문"))
  await closing
  expect(closed).toHaveBeenCalledWith({ revision: 4, body: "다음 질문" })
})

test("R04-AC7 거절된 대기 입력을 보존하고 같은 버전 재시도에 늦은 응답을 섞지 않는다", async () => {
  const initial = { revision: 5, body: "후속 입력" }
  const { result, save } = setup(initial)
  const first = await result.current.reserve()
  const switching = result.current.flush()
  act(() => result.current.reject(first))
  await expect(switching).resolves.toEqual(initial)
  expect(result.current.body).toBe(initial.body)
  const retried = await result.current.reserve()
  const cleared = { revision: 6, body: "" }
  act(() => {
    result.current.ack(first, cleared)
    result.current.reject(first)
  })
  expect(result.current.body).toBe(initial.body)
  await expect(result.current.reserve()).rejects.toThrow("busy")
  act(() => result.current.ack(retried, cleared))
  expect(result.current.body).toBe("")
  await expect(result.current.flush()).resolves.toEqual(cleared)
  expect(save).not.toHaveBeenCalled()
})

test("R14-AC3 회수 완료 전 편집이 겹치면 회수본을 덮어쓰지 않고 비교할 입력을 유지한다", async () => {
  const { result, save } = setup()
  const taking = await result.current.reserve()
  const switching = result.current.flush()
  await act(async () => {
    result.current.change("로컬 입력")
    result.current.ack(taking, { revision: 1, body: "회수본" })
    await expect(switching).rejects.toThrow("stale")
  })
  expect(result.current.body).toBe("로컬 입력")
  expect(result.current.error).toBe("stale")
  act(() => result.current.change("추가 입력"))
  await expect(result.current.flush()).rejects.toThrow("stale")
  expect(save).not.toHaveBeenCalled()
})

test("R14-AC3 이전 저장 응답은 예약을 실패시키고 실제 종료를 허용하지 않는다", async () => {
  const { result, save } = setup({ revision: 6, body: "지난 초안" })
  save.mockResolvedValueOnce(saved(5, "입력"))
  await act(async () => {
    result.current.change("입력")
    const sending = result.current.reserve()
    const closing = result.current.flush()
    await expect(sending).rejects.toThrow("stale")
    await expect(closing).rejects.toThrow("stale")
  })
  expect(result.current.body).toBe("입력")
  expect(result.current.error).toBe("stale")
  expect(save).toHaveBeenCalledTimes(1)
})

test("R04-AC6 회수한 본문을 적용하되 전송 ACK에 담긴 외부 편집을 접수로 오인하지 않는다", async () => {
  const { result, save } = setup()
  const taking = await result.current.reserve()
  const recovered = { revision: 1, body: "되찾은 입력" }
  act(() => result.current.ack(taking, recovered))
  expect(result.current.body).toBe(recovered.body)
  const sent = await result.current.reserve()
  expect(sent).toEqual(recovered)
  act(() => result.current.ack(sent, { revision: 2, body: "다른 입력" }))
  expect(result.current.body).toBe(recovered.body)
  await expect(result.current.flush()).rejects.toThrow("stale")
  expect(save).not.toHaveBeenCalled()
})

test("R04-AC7 거절 대기 중 다시 입력한 같은 문장은 별도 버전으로 보낸다", async () => {
  const initial = { revision: 3, body: "추가 요청" }
  const { result, save } = setup(initial)
  save.mockResolvedValueOnce(saved(4, initial.body))
  const sent = await result.current.reserve()
  act(() => {
    result.current.change("")
    result.current.change(initial.body)
    result.current.reject(sent)
  })
  const next = await result.current.reserve()
  expect(next).toEqual({ revision: 4, body: initial.body })
  expect(save).toHaveBeenCalledWith({ ...scope, ...initial })
  act(() => result.current.ack(next, { revision: 5, body: "" }))
  expect(result.current.body).toBe("")
})

test("R03-AC4 전환 후 역순으로 도착한 이전 세대의 저장 실패와 ACK가 새 입력에 섞이지 않는다", async () => {
  const { result, save, rerender } = setup()
  const delayed = Promise.withResolvers<Reply>()
  save.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(saved(3, "현재 세대"))
  act(() => result.current.change("이전 세대"))
  const previous = result.current.flush()
  const reopened = {
    scope,
    generation: crypto.randomUUID(),
    initial: { revision: 2, body: "복원" },
  }
  rerender(reopened)
  expect(result.current.body).toBe("복원")
  act(() => result.current.change("현재 세대"))
  rerender({ ...reopened, scope: { ...scope } })
  const sent = await result.current.reserve()
  expect(sent).toEqual({ revision: 3, body: "현재 세대" })
  await act(async () => {
    delayed.reject(new Error("연결 예외 원문"))
    await expect(previous).rejects.toThrow("disconnected")
  })
  expect(result.current.error).toBeUndefined()
  expect(result.current.body).toBe(sent.body)
  const other = { ...scope, sessionId: crypto.randomUUID() }
  rerender({ ...reopened, scope: other, initial: sent })
  const current = await result.current.reserve()
  act(() => result.current.ack(sent, { revision: 4, body: "" }))
  expect(result.current.body).toBe(sent.body)
  act(() => result.current.reject(current))
  await expect(result.current.flush()).resolves.toEqual(sent)
})
