// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm"
import { expect, onTestFinished, test, vi } from "vitest"
import { bindDisplay } from "./terminal-display"

function open() {
  const term = new Terminal()
  term.open(document.body)
  const onKey = vi.fn()
  const paste = vi.fn()
  const display = bindDisplay(term, onKey, paste)
  onTestFinished(() => display.dispose())
  function write(text: string, seq: number, delivery: "ok" | "lost" | "closed" = "ok") {
    const { promise, resolve } = Promise.withResolvers<void>()
    display.write(text, seq, delivery, resolve)
    return promise
  }
  return { term, display, write, onKey, paste }
}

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
})

test("R08-AC6 대체 버퍼의 표시 셀만 허용하고 너비 변경 뒤에는 선택을 지운다", async () => {
  const { term, display, write } = open()
  await write("outside\x1b[?1049h\x1b[Hshow\x1b[8mhide\x1b[0m", 1)
  term.select(0, 0, 8)
  expect(term.getSelection()).toBe("showhide")
  expect(display.selection()).toBeUndefined()
  term.select(0, 0, 4)
  const before = display.selection()
  expect(before).toMatchObject({ text: "show", buffer: "alternate" })
  display.resize(60, term.rows)
  expect(display.selection()).toBeUndefined()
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
