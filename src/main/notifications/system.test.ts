import { EventEmitter } from "node:events"
import type { Tray } from "electron"
import { afterEach, expect, test, vi } from "vitest"
import { windowsNotices } from "./system"

// 이중 클릭·닫힘 순서 역전은 시스템 표시 없이 주입한다. 실제 Windows 인수와 구분한다.
const sent = vi.hoisted(() => [] as (EventEmitter & { close: () => void; options: unknown })[])
const constructed = vi.hoisted(() => vi.fn())
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events")
  return {
    Notification: class extends EventEmitter {
      static isSupported() {
        return true
      }
      close = vi.fn()
      constructor(readonly options: unknown) {
        super()
        constructed()
      }
      show() {
        sent.push(this)
      }
    },
  }
})
afterEach(() => {
  sent.length = 0
  constructed.mockClear()
})
const item = { title: "Question", body: "Session 5840fd96", silent: true }
function setup(mode: "Portable" | (() => boolean)) {
  const tray = Object.assign(new EventEmitter(), {
    displayBalloon: vi.fn(),
    removeBalloon: vi.fn(),
  })
  const inbox = vi.fn()
  const notices = windowsNotices(mode, tray as unknown as Tray, inbox)
  return { notices, tray, inbox }
}

test("R07-AC3·4 Windows 등록을 매번 확인하고 실패·회수한 알림을 다시 열지 않는다", () => {
  let installed = false
  const { notices, inbox } = setup(() => installed)
  notices.show("unregistered", item)
  expect(sent).toHaveLength(0)
  installed = true
  notices.show("first", item)
  notices.show("second", item)
  expect(sent.map((n) => n.options)).toEqual([item, item])
  installed = false
  notices.show("missing", item)
  expect(sent).toHaveLength(2)
  sent[1]?.emit("click")
  sent[1]?.emit("click")
  notices.clear("first")
  expect(sent[0]?.close).toHaveBeenCalledOnce()
  sent[0]?.emit("click")
  expect(inbox.mock.calls).toEqual([["second"]])
  installed = true
  notices.show("failed", item)
  sent.at(-1)?.emit("failed", {}, "private failure")
  sent.at(-1)?.emit("click")
  notices.show("previous", item)
  sent.at(-1)?.emit("close")
  sent.at(-1)?.emit("click")
  notices.show("disabled", item)
  notices.clear()
  expect(sent.at(-1)?.close).toHaveBeenCalledOnce()
  sent.at(-1)?.emit("click")
  expect(inbox).toHaveBeenCalledOnce()
})

test("R07-AC3 읽지 않은 항목이 많아도 최신 표시만 보관하고 밀려난 항목으로 이동하지 않는다", () => {
  const { notices, inbox } = setup(() => true)
  for (let n = 0; n < 100; n++) notices.show(String(n), item)
  expect(sent[0]?.close).toHaveBeenCalledOnce()
  sent[0]?.emit("click")
  sent.at(-1)?.emit("click")
  expect(inbox.mock.calls).toEqual([["99"]])
})

test("R07-AC4 Portable은 앞선 풍선이 뒤바뀌어도 알림함만 열고 끈 뒤에는 클릭을 무시한다", () => {
  const { notices, tray, inbox } = setup("Portable")
  notices.show("first", item)
  notices.show("second", { ...item, silent: false })
  expect(constructed).not.toHaveBeenCalled()
  expect(sent).toHaveLength(0)
  expect(tray.displayBalloon.mock.calls.map(([options]) => options.noSound)).toEqual([true, false])
  notices.clear("first")
  expect(tray.removeBalloon).not.toHaveBeenCalled()
  tray.emit("balloon-click")
  expect(inbox.mock.calls).toEqual([[]])
  notices.clear("second")
  tray.emit("balloon-click")
  expect(inbox).toHaveBeenCalledOnce()
  notices.show("third", item)
  notices.clear()
  expect(tray.removeBalloon).toHaveBeenCalled()
  tray.emit("balloon-click")
  expect(inbox).toHaveBeenCalledOnce()
})
