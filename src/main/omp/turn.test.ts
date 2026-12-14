import { expect, test } from "vitest"
import type { Finish } from "../../shared/chat"
import type { Frame } from "./rpc"
import { Turn } from "./turn"

function user(body: string, steering = false) {
  return { role: "user", attribution: "user", content: [{ type: "text", text: body }], steering }
}

function start() {
  const turn = new Turn()
  turn.register("p", "prompt", "첫 질문")
  const message = user("첫 질문")
  turn.event({ type: "message_start", messageId: "msg-1", message })
  turn.event({ type: "message_end", messageId: "msg-1", message })
  return turn
}

function result(id: string, status: Finish = "completed", sessionSettled = true) {
  return { type: "prompt_result", id, status, agentInvoked: true, sessionSettled }
}

function assistant(text: string, stopReason = "stop") {
  return { role: "assistant", content: [{ type: "text", text }], stopReason }
}

function delta(text: string, messageId = "msg-2", message = assistant(text)) {
  return {
    type: "message_update",
    messageId,
    message,
    assistantMessageEvent: { type: "text_delta", delta: text, contentIndex: 0, partial: message },
  }
}

test("R04-AC5 시작과 끝의 스냅샷을 덧붙이지 않고 델타만 잇고 실제 요청 결과로 종료한다", () => {
  const turn = start()
  const text = "한글\n```ts\n42\n```"
  turn.event({ type: "message_start", messageId: "msg-2", message: assistant("한글") })
  turn.event(delta("한"))
  expect(turn.stream).toBe("한")
  turn.event(delta("글\n```ts\n"))
  turn.event(delta("42\n```"))
  expect(turn.stream).toBe(text)
  turn.event({ type: "message_end", messageId: "msg-2", message: assistant(text) })
  expect(turn.stream).toBeUndefined()
  expect(turn.messages).toStrictEqual([
    { role: "user", text: "첫 질문" },
    { role: "assistant", text },
  ])
  turn.event({ type: "agent_end" })
  turn.event({ type: "session_settled" })
  expect(turn.done).toBe(false)
  expect(turn.result("p")).toBeUndefined()
  turn.event(result("p"))
  expect(turn.done).toBe(true)
  expect(turn.outcome).toBe("completed")
})

test("R04-AC5 내부 지시·숨은 블록과 추론·오류 원문은 델타와 대화에 섞지 않는다", () => {
  const turn = start()
  for (const [messageId, message] of [
    ["system", { role: "system", content: "내부" }],
    ["child", { ...user("내부"), attribution: "agent" }],
    ["hidden", { ...assistant("내부"), hidden: true }],
  ] as const) {
    turn.event({ type: "message_start", messageId, message })
    turn.event({ type: "message_end", messageId, message })
  }
  const messageId = "msg-2"
  turn.event({ type: "message_start", messageId, message: assistant("") })
  turn.event({
    type: "message_update",
    messageId,
    assistantMessageEvent: { type: "thinking_delta", delta: "내부" },
  })
  const hidden = { ...assistant("내부"), content: [{ type: "text", text: "내부", private: true }] }
  turn.event(delta("내부", messageId, hidden))
  const mixed = delta("내부")
  turn.event({
    ...mixed,
    assistantMessageEvent: { ...mixed.assistantMessageEvent, partial: hidden },
  })
  turn.event({ ...mixed, message: { ...mixed.message, synthetic: true } })
  expect(turn.stream).toBeUndefined()
  turn.event({ type: "message_end", messageId, message: assistant("내부", "error") })
  turn.event({ ...result("p", "error"), error: "내부" })
  expect(turn.messages).toStrictEqual([{ role: "user", text: "첫 질문" }])
  expect(turn.outcome).toBe("error")
})

function queue(steering: string[], followUp: string[], liveSteered = 0) {
  return { type: "queue_update", steering, followUp, liveSteered }
}

function interleaved() {
  const turn = start()
  turn.register("s1", "steer", "같은 지시")
  turn.event(queue(["같은 지시"], []))
  turn.register("f1", "followUp", "같은 지시")
  turn.event(queue(["같은 지시"], ["같은 지시"]))
  turn.register("s2", "steer", "같은 지시")
  turn.event(queue(["같은 지시", "같은 지시"], ["같은 지시"]))
  turn.register("f2", "followUp", "후속 둘")
  turn.event(queue(["같은 지시", "같은 지시"], ["같은 지시", "후속 둘"]))
  return turn
}

function apply(turn: Turn, messageId: string, message: unknown, change: Frame) {
  turn.event({ type: "message_start", messageId, message })
  turn.event(change)
  turn.event({ type: "message_end", messageId, message })
}

test("R04-AC7 교차 대기를 등록순으로 보여 주되 같은 문장은 종류별 선입순으로 실행하고 늦은 결과까지 기다린다", () => {
  const turn = interleaved()
  expect(
    turn.matches({
      steering: ["같은 지시", "같은 지시"],
      followUp: ["같은 지시", "후속 둘"],
      liveSteered: 0,
    }),
  ).toBe(true)
  expect(
    turn.matches({
      steering: ["같은 지시", "같은 지시"],
      followUp: ["후속 둘", "같은 지시"],
      liveSteered: 0,
    }),
  ).toBe(false)
  expect(turn.queue).toStrictEqual([
    { id: "s1", kind: "steer", body: "같은 지시", removable: true },
    { id: "f1", kind: "followUp", body: "같은 지시", removable: true },
    { id: "s2", kind: "steer", body: "같은 지시", removable: false },
    { id: "f2", kind: "followUp", body: "후속 둘", removable: true },
  ])
  turn.event(queue(["같은 지시", "같은 지시"], ["같은 지시", "후속 둘"], 1))
  expect(turn.queue.map((q) => q.removable)).toEqual([false, true, true, true])
  apply(turn, "msg-3", user("같은 지시", true), queue(["같은 지시"], ["같은 지시", "후속 둘"]))
  turn.event(queue(["같은 지시"], ["같은 지시", "후속 둘"], 1))
  apply(turn, "msg-5", user("같은 지시", true), queue([], ["같은 지시", "후속 둘"]))
  apply(turn, "msg-7", user("같은 지시"), queue([], ["후속 둘"]))
  apply(turn, "msg-9", user("후속 둘"), queue([], []))
  expect(turn.queue).toEqual([])
  expect(turn.consumed).toStrictEqual([
    { id: "p", kind: "prompt", body: "첫 질문" },
    { id: "s1", kind: "steer", body: "같은 지시" },
    { id: "s2", kind: "steer", body: "같은 지시" },
    { id: "f1", kind: "followUp", body: "같은 지시" },
    { id: "f2", kind: "followUp", body: "후속 둘" },
  ])
  for (const id of ["f1", "s2", "f2", "p"]) turn.event(result(id))
  expect(turn.done).toBe(false)
  turn.event(result("s1", "error"))
  expect(turn.done).toBe(true)
  expect(turn.outcome).toBe("error")
})

test("R04-AC7 중복의 첫 미소비만 제거하고 큐와 요청별 aborted가 다 맞을 때까지 보류한다", () => {
  const turn = start()
  turn.register("s1", "steer", "중복")
  turn.event(queue(["중복"], []))
  turn.register("s2", "steer", "중복")
  turn.event(queue(["중복", "중복"], []))
  expect(() => turn.removing("s2")).toThrow("stale")
  expect(turn.removing("s1")).toEqual({ queue: "steering", message: "중복" })
  turn.event(queue(["중복"], []))
  expect(turn.removed("s1", { removed: true })).toBe(true)
  expect(turn.queue.map((q) => q.id)).toEqual(["s1", "s2"])
  turn.event(result("s1", "aborted", false))
  expect(turn.queue).toEqual([{ id: "s2", kind: "steer", body: "중복", removable: true }])
  turn.event(queue(["중복"], [], 1))
  expect(() => turn.removing("s2")).toThrow("stale")
  apply(turn, "msg-3", user("중복", true), queue([], []))
  turn.event(result("s2"))
  expect(turn.done).toBe(false)
  turn.event(result("p"))
  expect(turn.outcome).toBe("completed")
  expect(turn.consumed.map((i) => i.id)).toEqual(["p", "s2"])
})

function returned(text: string) {
  return { text, richText: [text] }
}

test("R04-AC6 교차 대기 전체를 원순서로 회수해도 중단된 부분과 늦은 실행 결과는 따로 기다린다", () => {
  const turn = interleaved()
  const messageId = "msg-2"
  turn.event({ type: "message_start", messageId, message: assistant("부분") })
  turn.event(delta("부분"))
  turn.stopping()
  expect(() => turn.register("later", "followUp", "중단 후")).toThrow("busy")
  turn.event(queue([], []))
  turn.event({ type: "message_end", messageId, message: assistant("부분", "aborted") })
  expect(turn.messages.at(-1)).toStrictEqual({ role: "assistant", text: "부분", stopped: true })
  expect(
    turn.restored({
      steering: [returned("같은 지시"), returned("같은 지시")],
      followUp: [returned("같은 지시"), returned("후속 둘")],
    }),
  ).toEqual(["s1", "f1", "s2", "f2"])
  expect(turn.consumed.map((i) => i.id)).toEqual(["p"])
  for (const id of ["s1", "f1", "s2", "f2"]) turn.event(result(id, "aborted"))
  expect(turn.done).toBe(false)
  turn.event(result("p", "aborted"))
  expect(turn.done).toBe(true)
  expect(turn.outcome).toBe("aborted")
})

test("R04-AC6 누락·잘림·잘못된 회수 결과는 성공으로 표시하지 않는다", () => {
  for (const response of [
    { steering: [{ text: "대기", truncated: true }], followUp: [] },
    { steering: [{ text: "대기", imagesDropped: true }], followUp: [] },
    { steering: [{ text: "대기", richText: ["다른 문장"] }], followUp: [] },
    { steering: [returned("대기")], followUp: [], truncated: true },
    { steering: [null], followUp: [] },
    { steering: [], followUp: [returned("대기")] },
    { steering: [], followUp: [] },
  ]) {
    const turn = start()
    turn.register("s", "steer", "대기")
    turn.event(queue(["대기"], []))
    turn.stopping()
    turn.event(queue([], []))
    turn.event(result("s", "aborted"))
    turn.event(result("p", "aborted"))
    expect(() => turn.restored(response)).toThrow("disconnected")
    expect(turn.done).toBe(false)
  }
})

test.each(["지시만", "후속과 중복 지시", "사용자 메시지 시작", "첫 지시가 다른 응답"])(
  "R04-AC6 liveSteered와 중단의 경합: %s",
  (state) => {
    const single = state === "지시만"
    const started = state === "사용자 메시지 시작"
    const turn = single ? start() : interleaved()
    if (single) turn.register("s1", "steer", "같은 지시")
    turn.event(
      queue(
        single ? ["같은 지시"] : ["같은 지시", "같은 지시"],
        single ? [] : ["같은 지시", "후속 둘"],
        1,
      ),
    )
    turn.stopping()
    const first = queue(single ? [] : ["같은 지시"], single ? [] : ["같은 지시", "후속 둘"])
    if (started) apply(turn, "msg-2", user("같은 지시", true), first)
    else turn.event(first)
    if (!single) turn.event(queue([], []))
    const texts =
      single || started
        ? ["같은 지시"]
        : [state === "첫 지시가 다른 응답" ? "다른 문장" : "같은 지시", "같은 지시"]
    const restore = () =>
      turn.restored({
        steering: texts.map(returned),
        followUp: single ? [] : ["같은 지시", "후속 둘"].map(returned),
      })
    if (state === "첫 지시가 다른 응답") {
      expect(restore).toThrow("disconnected")
      expect(turn.done).toBe(false)
      return
    }
    const ids = single ? ["s1"] : ["s1", "f1", "s2", "f2"]
    expect(restore()).toEqual(started ? ids.slice(1) : ids)
    expect(turn.consumed.map(({ id }) => id)).toEqual(started ? ["p", "s1"] : ["p"])
    for (const id of ids) turn.event(result(id, "aborted"))
    expect(turn.done).toBe(false)
    turn.event(result("p", "aborted"))
    expect(turn.outcome).toBe("aborted")
  },
)
test.each([true, false])(
  "R04-AC6 사용자 입력을 시작해도 원본에 반영되기 전 회수했다면 누락하지 않는다 (부분 비움 %s)",
  (partial) => {
    const turn = interleaved()
    turn.event(queue(["같은 지시", "같은 지시"], ["같은 지시", "후속 둘"], 2))
    turn.stopping()
    turn.event({ type: "message_start", messageId: "msg-2", message: user("같은 지시", true) })
    if (partial) turn.event(queue([], ["같은 지시", "후속 둘"]))
    turn.event(queue([], []))
    for (const id of ["s1", "f1", "s2", "f2", "p"]) turn.event(result(id, "aborted"))
    expect(
      turn.restored({
        steering: [returned("같은 지시"), returned("같은 지시")],
        followUp: [returned("같은 지시"), returned("후속 둘")],
      }),
    ).toEqual(["s1", "f1", "s2", "f2"])
    expect(turn.consumed.map((i) => i.id)).toEqual(["p"])
    expect(turn.done).toBe(true)
    expect(() =>
      turn.event({ type: "message_end", messageId: "msg-2", message: user("같은 지시", true) }),
    ).toThrow("disconnected")
  },
)
test("R04-AC6 늦은 중단은 이미 가져간 선두의 중복 지시를 회수하거나 원본 저장으로 단정하지 않는다", () => {
  const turn = interleaved()
  turn.event(queue(["같은 지시", "같은 지시"], ["같은 지시", "후속 둘"], 1))
  turn.stopping()
  turn.event(queue([], []))
  for (const id of ["s1", "s2", "f1", "f2", "p"]) turn.event(result(id, "aborted"))
  expect(turn.done).toBe(false)
  expect(
    turn.restored({
      steering: [returned("같은 지시")],
      followUp: [returned("같은 지시"), returned("후속 둘")],
    }),
  ).toEqual(["f1", "s2", "f2"])
  expect(turn.consumed.map((i) => i.id)).toEqual(["p"])
  expect(turn.done).toBe(true)
})

test("R04-AC7 거절된 입력 대신 유휴 경합으로 일반 턴이 된 같은 문장만 소비한다", () => {
  const turn = start()
  turn.register("declined", "followUp", "동일")
  turn.reject("declined")
  expect(turn.result("declined")).toBe("error")
  turn.register("late", "steer", "동일")
  turn.event(result("p"))
  expect(turn.done).toBe(false)
  const message = user("동일")
  turn.event({ type: "message_start", messageId: "msg-3", message })
  turn.event({ type: "message_end", messageId: "msg-3", message })
  expect(turn.consumed.map((i) => i.id)).toEqual(["p", "late"])
  expect(turn.queue).toEqual([])
  turn.event(result("late"))
  expect(turn.outcome).toBe("completed")

  const rejected = new Turn()
  rejected.register("first", "prompt", "거절")
  rejected.reject("first")
  expect(rejected.outcome).toBe("error")
})

test("R04-AC5 다른 메시지의 델타·재사용된 메시지 ID·미등록 또는 상충한 요청 결과는 섞지 않는다", () => {
  const turn = start()
  const messageId = "msg-2"
  turn.event({ type: "message_start", messageId, message: assistant("") })
  expect(() => turn.event(delta("혼입", "msg-3"))).toThrow("disconnected")
  expect(turn.stream).toBeUndefined()
  turn.event({ type: "message_end", messageId, message: assistant("응답") })
  expect(() => turn.event(result("unregistered"))).toThrow("disconnected")
  expect(turn.done).toBe(false)
  turn.event(result("p", "aborted"))
  turn.event(result("p", "aborted"))
  expect(() => turn.event(result("p", "completed"))).toThrow("disconnected")
  expect(turn.result("p")).toBe("aborted")
  expect(() =>
    turn.event({ type: "message_start", messageId, message: assistant("혼입") }),
  ).toThrow("disconnected")
  expect(turn.messages.map((row) => row.text)).toEqual(["첫 질문", "응답"])
})

test("R04-AC7 같은 문장을 먼저 대기시켜도 원 요청을 우선 대조하고 시작과 끝의 종류가 다르면 소비를 확정하지 않는다", () => {
  const turn = new Turn()
  turn.register("p", "prompt", "같은 문장")
  turn.register("f", "followUp", "같은 문장")
  turn.event(queue([], ["같은 문장"]))
  const message = user("같은 문장")
  turn.event({ type: "message_start", messageId: "msg-1", message })
  turn.event({ type: "message_end", messageId: "msg-1", message })
  expect(turn.consumed.map((i) => i.id)).toEqual(["p"])
  turn.event({ type: "message_start", messageId: "msg-3", message })
  turn.event(queue([], []))
  expect(() =>
    turn.event({ type: "message_end", messageId: "msg-3", message: user("같은 문장", true) }),
  ).toThrow("disconnected")
  expect(turn.consumed.map((i) => i.id)).toEqual(["p"])
})

test("R04-AC7 제거보다 소비가 먼저면 성공으로 표시하지 않고 이후 결과도 그 요청에 귀속한다", () => {
  const turn = start()
  turn.register("f", "followUp", "먼저 실행")
  turn.event(queue([], ["먼저 실행"]))
  expect(turn.removing("f")).toEqual({ queue: "followUp", message: "먼저 실행" })
  apply(turn, "msg-3", user("먼저 실행"), queue([], []))
  expect(turn.removed("f", { removed: false })).toBe(false)
  expect(turn.consumed.map((i) => i.id)).toEqual(["p", "f"])
  turn.event(result("p"))
  turn.event(result("f", "aborted"))
  expect(turn.outcome).toBe("aborted")
})

test("R04-AC6 회수 응답과 실행 결과가 모순되면 순서와 무관하게 회수로 종결하지 않는다", () => {
  for (const before of [true, false]) {
    const turn = start()
    turn.register("s", "steer", "문장")
    turn.event(queue(["문장"], []))
    turn.stopping()
    turn.event(queue([], []))
    turn.event(result("p", "aborted"))
    const restore = () => turn.restored({ steering: [returned("문장")], followUp: [] })
    const complete = () => turn.event(result("s"))
    if (before) {
      complete()
      expect(restore).toThrow("disconnected")
    } else {
      restore()
      expect(complete).toThrow("disconnected")
    }
    expect(turn.done).toBe(false)
  }
})

test("R04-AC7 제거 요청 뒤 선두가 이미 실행되면 중복된 다음 항목의 감소를 대상 제거로 단정하지 않는다", () => {
  const turn = interleaved()
  turn.removing("s1")
  const followUp = ["같은 지시", "후속 둘"]
  turn.event(queue(["같은 지시", "같은 지시"], followUp, 1))
  expect(() => turn.event(queue(["같은 지시"], followUp, 1))).toThrow("disconnected")
  expect(turn.queue.map((row) => row.id)).toEqual(["s1", "f1", "s2", "f2"])
})

test("R04-AC7 잘못된 구분이나 숨은 블록을 섞은 사용자 메시지로 원본 저장을 확인하지 않는다", () => {
  for (const message of [
    { ...user("대기"), steering: "false" },
    {
      ...user("대기"),
      content: [
        { type: "text", text: "대기" },
        { type: "text", text: "내부", hidden: true },
      ],
    },
  ]) {
    const turn = start()
    turn.register("f", "followUp", "대기")
    turn.event(queue([], ["대기"]))
    expect(() => apply(turn, "msg-3", message, queue([], []))).toThrow("disconnected")
    expect(turn.consumed.map((i) => i.id)).toEqual(["p"])
  }
})
