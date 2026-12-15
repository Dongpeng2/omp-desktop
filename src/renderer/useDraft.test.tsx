// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import type { z } from "zod"
import type { Draft } from "../shared/chat"
import type { sessionApi } from "../shared/session"
import { useDraft } from "./useDraft"

const scope = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
}
const generation = crypto.randomUUID()
const empty = { revision: 0, body: "" }

type Save = Window["desktop"]["session"]["draft"]
type Reply = z.output<typeof sessionApi.draft.response>
function saved(revision: number, body: string): Reply {
  return { requestId: crypto.randomUUID(), ok: true, data: { revision, body } }
}

function setup(initial: Draft = empty) {
  const save = vi.fn<Save>()
  vi.stubGlobal("desktop", { session: { draft: save } })
  const hook = renderHook((props) => useDraft(props.scope, props.generation, props.initial), {
    initialProps: { scope, generation, initial },
  })
  return { ...hook, save }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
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
