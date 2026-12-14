import { expect, test } from "vitest"
import { DesktopError } from "../ipc"
import { Prompts } from "./prompts"

const frame = {
  type: "extension_ui_request",
  id: "F",
  method: "form",
  html: '<form><label>제목<input name="title" required></label></form>',
}

test("R05-AC3 시작 전 질문을 열고 잘못된 답을 고치면 원래 조건으로 한 번만 제출한다", () => {
  const prompts = new Prompts()
  prompts.reserve(frame.id)
  const { id, question } = prompts.open({
    ...frame,
    html: `<form><label>제목<input name="title" value="기본" required></label>
      <select name="lang" multiple required>
        <option value="ko">한글</option><option value="en">영어</option>
      </select></form>`,
  })
  expect(id).toBe("F")
  expect(question.items).toMatchObject([
    { label: "제목", required: true, value: "기본" },
    { name: "lang", multiple: true, options: [{ value: "ko" }, { value: "en" }] },
  ])
  question.items.length = 0
  const data = { title: "한글", lang: ["ko"] }
  for (const invalid of [
    undefined,
    {},
    { ...data, extra: 1 },
    { ...data, lang: ["other"] },
    { ...data, lang: new Proxy(data.lang, {}) },
  ])
    expect(() => prompts.answer(id, invalid)).toThrow(new DesktopError("invalid"))
  const response = prompts.answer(id, data)
  data.lang.push("en")
  expect(response).toStrictEqual({
    type: "extension_ui_response",
    id: "F",
    data: { title: "한글", lang: ["ko"] },
  })
  expect(() => prompts.answer(id, data)).toThrow(DesktopError)
  expect(() => prompts.reserve(id)).toThrow(DesktopError)
})

test("R05-AC4 F·U·H가 공유하는 ID는 즉시 한 번만 열고 모호해진 질문에는 답하지 않는다", () => {
  const prompts = new Prompts()
  for (const id of ["", "  ", "F\n", "F\u200b", "F\ud800", "a".repeat(1024)])
    expect(() => prompts.reserve(id)).toThrow(new DesktopError("invalid"))
  expect(() => prompts.open(frame)).toThrow(DesktopError)
  prompts.reserve("U")
  prompts.reserve("H")
  expect(() => prompts.open({ ...frame, id: "U" })).toThrow(DesktopError)
  expect(() => prompts.open({ ...frame, id: "H" })).toThrow(DesktopError)
  for (const id of ["U", "H"]) {
    expect(() => prompts.reserve(id)).toThrow(DesktopError)
    expect(() => prompts.answer(id, { title: "한글" })).toThrow(DesktopError)
  }
  prompts.reserve("F")
  prompts.open(frame)
  expect(() => prompts.reserve("F")).toThrow(DesktopError)
  expect(() => prompts.answer("F", { title: "한글" })).toThrow(DesktopError)
})

test("R05-AC4 기한·미지원 형식·위험한 질문은 거절하고 같은 ID의 재생을 차단한다", () => {
  for (const invalid of [
    null,
    { ...frame, method: "select" },
    { ...frame, type: "host_tool_call" },
    { ...frame, id: 1 },
    { ...frame, timeout: 0 },
    { ...frame, timeout: 30 },
    { ...frame, approval: true },
    Object.defineProperty({ ...frame }, "timeout", { value: 1 }),
    { ...frame, html: "<form><script>unsafe()</script></form>" },
    { ...frame, html: frame.html.repeat(2) },
    { ...frame, html: '<form><input name="x"><input name="x"></form>' },
  ]) {
    const prompts = new Prompts()
    prompts.reserve(frame.id)
    expect(() => prompts.open(invalid)).toThrow(new DesktopError("unsupported"))
    expect(() => prompts.open(frame)).toThrow(DesktopError)
    expect(() => prompts.reserve(frame.id)).toThrow(DesktopError)
    expect(() => prompts.answer(frame.id, null)).toThrow(DesktopError)
  }
})

test("R05-AC3 사용자 취소만 한 번 전송하고 OMP가 철회한 대상의 뒤늦은 제출은 막는다", () => {
  const prompts = new Prompts()
  for (const id of ["F1", "F2", "F3"]) {
    prompts.reserve(id)
    prompts.open({ ...frame, id })
  }
  const cancel = { id: "새-요청", targetId: "F1" }
  prompts.cancel(cancel.targetId)
  prompts.cancel(cancel.targetId)
  expect(() => prompts.answer("F1", { title: "지연" })).toThrow(DesktopError)
  expect(() => prompts.answer(cancel.id, null)).toThrow(DesktopError)
  expect(() => prompts.reserve("F1")).toThrow(DesktopError)
  expect(prompts.answer("F2", null)).toStrictEqual({
    type: "extension_ui_response",
    id: "F2",
    cancelled: true,
  })
  expect(() => prompts.answer("F2", { title: "지연" })).toThrow(DesktopError)
  expect(() => prompts.reserve("F2")).toThrow(DesktopError)
  expect(prompts.answer("F3", { title: "계속" })).toStrictEqual({
    type: "extension_ui_response",
    id: "F3",
    data: { title: "계속" },
  })
  prompts.cancel("미도착")
  expect(() => prompts.reserve("미도착")).toThrow(DesktopError)
  prompts.reserve(frame.id)
  prompts.cancel(frame.id)
  expect(() => prompts.open(frame)).toThrow(DesktopError)
})

test("R05-AC4 종료한 실행의 예약·대기 질문을 폐기하고 다른 실행의 동일 ID와 구분한다", () => {
  const previous = new Prompts()
  const current = new Prompts()
  for (const run of [previous, current]) {
    run.reserve(frame.id)
    run.open(frame)
  }
  previous.reserve("F2")
  previous.close()
  previous.close()
  previous.cancel(frame.id)
  expect(() => previous.open({ ...frame, id: "F2" })).toThrow(DesktopError)
  expect(() => previous.answer(frame.id, { title: "이전" })).toThrow(DesktopError)
  expect(() => previous.answer(frame.id, null)).toThrow(DesktopError)
  for (const id of ["F", "U", "H"]) expect(() => previous.reserve(id)).toThrow(DesktopError)
  expect(current.answer(frame.id, { title: "현재" })).toStrictEqual({
    type: "extension_ui_response",
    id: "F",
    data: { title: "현재" },
  })
})
