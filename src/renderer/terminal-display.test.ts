// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm"
import { expect, onTestFinished, test, vi } from "vitest"
import { bindDisplay } from "./terminal-display"

function open() {
  const host = document.body.appendChild(document.createElement("div"))
  const term = new Terminal()
  // jsdom에는 글꼴 측정이 없다. xterm이 실제로 행 단위 스크롤을 하도록 셀 크기를 준다.
  function measure(this: HTMLElement) {
    return (this.textContent?.length ?? 0) * 8
  }
  const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(measure)
  const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(16)
  onTestFinished(() => {
    width.mockRestore()
    height.mockRestore()
  })
  term.open(host)
  const grid = host.querySelector(".xterm-screen")
  if (!grid) throw new Error("터미널 격자 없음")
  const rect = () => new DOMRect(0, 0, term.cols * 8, term.rows * 16)
  vi.spyOn(host, "getBoundingClientRect").mockImplementation(rect)
  vi.spyOn(host, "clientWidth", "get").mockImplementation(() => term.cols * 8)
  vi.spyOn(host, "clientHeight", "get").mockImplementation(() => term.rows * 16)
  vi.spyOn(grid, "getBoundingClientRect").mockImplementation(rect)
  const onKey = vi.fn()
  const paste = vi.fn()
  const display = bindDisplay(term, onKey, paste)
  onTestFinished(() => {
    display.dispose()
    host.remove()
  })
  function paint(start = 0, end = term.rows - 1) {
    const { promise, resolve } = Promise.withResolvers<void>()
    const frame = term.onRender(() => {
      frame.dispose()
      resolve()
    })
    term.refresh(start, end)
    return promise
  }
  async function parse(text: string, seq: number, delivery: "ok" | "lost" | "closed" = "ok") {
    const { promise, resolve } = Promise.withResolvers<void>()
    display.write(text, seq, delivery, resolve)
    await promise
  }
  async function write(text: string, seq: number, delivery: "ok" | "lost" | "closed" = "ok") {
    await parse(text, seq, delivery)
    await paint()
  }
  return { term, host, grid, display, write, parse, paint, onKey, paste }
}

test("R08-AC4 숨은 탭은 화면을 그리지 않아도 파싱한 순서대로 수신을 확인한다", async () => {
  const { term, host, display } = open()
  host.hidden = true
  const received: string[] = []
  for (let seq = 1; seq <= 9; seq++) {
    display.write(String(seq), seq, "ok", () => {
      received.push(term.buffer.active.getLine(0)?.translateToString(true) ?? "")
    })
  }
  expect(received).toEqual([])
  const parsed = Promise.withResolvers<void>()
  term.write("", parsed.resolve)
  await parsed.promise
  expect(received).toEqual([
    "1",
    "12",
    "123",
    "1234",
    "12345",
    "123456",
    "1234567",
    "12345678",
    "123456789",
  ])
  term.selectAll()
  expect(display.selection()).toBeUndefined()
})

test("R08-AC6 숨은 탭의 출력은 다시 보이고 전체 화면이 그려진 뒤에만 쓴다", async () => {
  const { term, host, display, parse, paint } = open()
  host.hidden = true
  await parse("hidden", 1)
  await paint()
  host.hidden = false
  term.select(0, 0, 6)
  expect(display.selection()).toBeUndefined()
  await paint(0, term.rows - 2)
  expect(display.selection()).toBeUndefined()
  await paint(1)
  expect(display.selection()).toBeUndefined()
  await paint()
  term.select(0, 0, 6)
  expect(display.selection()).toMatchObject({ text: "hidden", seq: 1 })
  const parsed = parse("\rsecond", 2)
  expect(display.ready()).toBe(false)
  await parsed
  term.select(0, 0, 6)
  expect(display.ready()).toBe(false)
  expect(display.selection()).toBeUndefined()
  await paint()
  expect(display.ready()).toBe(true)
  expect(display.selection()).toBeUndefined()
  term.select(0, 0, 6)
  expect(display.selection()).toMatchObject({ text: "second", seq: 2 })
})

test("R08-AC6 숨은 동안 밀린 스크롤백은 현재 화면에 그린 행만 공유한다", async () => {
  const { term, host, display, parse, paint } = open()
  display.resize(40, 2)
  host.hidden = true
  await parse("first\r\nmiddle\r\nlast", 1)
  host.hidden = false
  display.invalidate()
  await paint()
  term.selectAll()
  expect(term.getSelection()).toContain("first")
  expect(display.selection()).toBeUndefined()
  term.select(0, 2, 4)
  expect(display.selection()).toMatchObject({ text: "last" })
  term.scrollToTop()
  expect(term.buffer.active.viewportY).toBe(0)
  term.select(0, 0, 5)
  expect(display.selection()).toBeUndefined()
  await paint()
  term.select(0, 0, 5)
  expect(display.selection()).toMatchObject({ text: "first" })
  term.select(0, 1, term.cols + 4)
  expect(term.getSelection()).toContain("last")
  expect(display.selection()).toBeUndefined()
})

test("R08-AC6 좁은 고정 격자에서 선택의 일부가 잘리거나 창이 숨겨지면 공유하지 않는다", async () => {
  const { term, host, grid, display, write, paint } = open()
  await write("abcdef\r\nsecond", 1)
  vi.mocked(grid.getBoundingClientRect).mockReturnValue(new DOMRect(-8, 0, 640, 384))
  term.select(0, 0, 4)
  expect(display.selection()).toBeUndefined()
  term.select(1, 0, 3)
  expect(display.selection()).toMatchObject({ text: "bcd" })
  term.select(1, 0, term.cols + 1)
  expect(display.selection()).toBeUndefined()
  vi.mocked(host.getBoundingClientRect).mockReturnValue(new DOMRect())
  await paint()
  expect(display.ready()).toBe(false)
})

test("R08-AC6 트레이에서 돌아온 뒤에도 새 전체 화면을 기다린다", async () => {
  const { term, display, write, paint } = open()
  const state = vi.spyOn(document, "visibilityState", "get")
  onTestFinished(() => state.mockRestore())
  await write("first", 1)
  state.mockReturnValue("hidden")
  document.dispatchEvent(new Event("visibilitychange"))
  await write("\rlater", 2)
  state.mockReturnValue("visible")
  document.dispatchEvent(new Event("visibilitychange"))
  term.select(0, 0, 5)
  expect(display.selection()).toBeUndefined()
  expect(display.ready()).toBe(false)
  await paint()
  term.select(0, 0, 5)
  expect(display.selection()).toMatchObject({ text: "later", seq: 2 })
})

test("R08-AC6 표시한 선택만 고정하고 출력 반영 중이거나 바뀐 뒤에는 재선택한다", async () => {
  const { term, display, write } = open()
  await write("A\x1b[32m한글\x1b[0mZ", 1)
  term.select(1, 0, 4)
  const selected = display.selection()
  expect(selected).toEqual({
    text: "한글",
    buffer: "normal",
    seq: 1,
    revision: expect.any(Number),
    start: { x: 1, y: 0 },
    end: { x: 5, y: 0 },
  })
  const pending = write("\rBnextZ", 2)
  expect(display.selection()).toBeUndefined()
  await pending
  expect(display.selection()).toBeUndefined()
  term.select(1, 0, 4)
  expect(display.selection()).toMatchObject({ text: "next", seq: 2 })
  expect(display.selection()?.revision).toBeGreaterThan(selected?.revision ?? 0)
  expect(selected?.text).toBe("한글")
})

test.each([
  [2, "lost"],
  [3, "ok"],
  [2, "closed"],
] as const)("R08-AC6 순서 %i, 상태 %s 이후에는 선택을 공유하지 않는다", async (seq, delivery) => {
  const { term, display, write } = open()
  await write("first", 1)
  await write("\rlater", seq, delivery)
  if (delivery !== "closed") await write("!", seq + 1)
  term.select(0, 0, 5)
  expect(term.getSelection()).toBe("later")
  expect(display.selection()).toBeUndefined()
  expect(display.ready()).toBe(false)
})

test("R08-AC6 대체 버퍼의 표시 셀만 허용하고 너비 변경 뒤에는 선택을 지운다", async () => {
  const { term, display, write, paint } = open()
  await write("outside\x1b[?1049h\x1b[Hshow\x1b[8mhide\x1b[0m", 1)
  term.select(0, 0, 8)
  expect(term.getSelection()).toBe("showhide")
  expect(display.selection()).toBeUndefined()
  term.select(0, 0, 4)
  const before = display.selection()
  expect(before).toMatchObject({ text: "show", buffer: "alternate" })
  display.resize(60, term.rows)
  expect(display.selection()).toBeUndefined()
  await paint()
  term.select(0, 0, 4)
  expect(display.selection()?.revision).toBeGreaterThan(before?.revision ?? 0)
  await write("\x1b[?1049l", 2)
  term.select(0, 0, 7)
  expect(display.selection()).toMatchObject({ text: "outside", buffer: "normal" })
})

test("R08-AC4 출력 제어열·프로그램 입력·합성 키는 사용자 입력이나 붙여넣기가 아니다", async () => {
  const { term, write, onKey, paste } = open()
  const response = vi.fn()
  term.onData(response)
  await write("\x1b[6n\x1b[c\x1b[?25$p\x1bP$qm\x1b\\\x1b]10;?\x07\x1b]5", 1)
  await write("2;c;YQ==\x07\x1b]8;;https://example.org\x07link\x1b]8;;\x07", 2)
  expect(response).not.toHaveBeenCalled()
  term.select(0, 0, 4)
  expect(term.getSelection()).toBe("link")
  term.input("generated")
  term.paste("generated")
  term.focus()
  const area = term.textarea
  if (!area) throw new Error("터미널 입력창 없음")
  area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13 }))
  area.dispatchEvent(new CompositionEvent("compositionend", { data: "한" }))
  area.dispatchEvent(new InputEvent("beforeinput", { data: "a", inputType: "insertText" }))
  area.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }))
  expect(onKey).not.toHaveBeenCalled()
  expect(paste).not.toHaveBeenCalled()
})

test("R08-AC6 위로 스크롤한 중에도 출력 반영을 마치고 지운 행은 재사용하지 않는다", async () => {
  const { term, display, write } = open()
  display.resize(40, 2)
  await write("top\r\nmiddle\r\nlast", 1)
  term.scrollToTop()
  await write("!", 2)
  term.select(0, 0, 3)
  expect(display.selection()).toMatchObject({ text: "top", seq: 2 })
  term.clear()
  expect(display.selection()).toBeUndefined()
})
