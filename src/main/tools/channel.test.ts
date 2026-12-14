import { expect, test, vi } from "vitest"
import { ToolChannel } from "./channel"

const ask = {
  type: "extension_ui_request",
  method: "form",
  id: "F1",
  html: "<form><input name=x></form>",
}

test("R05-AC4 연결 준비부터 실행 전까지 대기 폼을 같은 채널로만 취소하고 중복은 승인하지 않는다", () => {
  const channel = new ToolChannel()
  expect(() => channel.accept(ask, false)).toThrow("disconnected")
  const notify = vi.fn(async () => {}),
    terminate = vi.fn(async () => {})
  channel.attach({ notify, terminate })
  expect(channel.accept({ ...ask, id: "F2" }, false)).toBe(false)
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    type: "extension_ui_response",
    id: "F2",
    cancelled: true,
  })
  expect(() => channel.accept({ ...ask, id: "F2" }, true)).toThrow("stale")
  expect(channel.accept({ ...ask, id: "F3" }, true)).toBe(true)
  expect(
    channel.accept(
      { type: "extension_ui_request", id: "F4", method: "cancel", targetId: "F2" },
      false,
    ),
  ).toBe(false)
  expect(notify).toHaveBeenCalledTimes(1)
  expect(() => channel.accept({ ...ask, id: "\u2066" }, false)).toThrow("invalid")
  expect(() => channel.accept({ type: "host_tool_call", id: "h1" }, false)).toThrow("denied")
})

test("R05-AC4 준비된 연결에서 폼 취소 전달이 실패하면 그 연결도 닫는다", async () => {
  const channel = new ToolChannel()
  const terminate = vi.fn(async () => {})
  channel.attach({
    notify: async () => {
      throw Error("closed")
    },
    terminate,
  })
  channel.accept(ask, false)
  await Promise.resolve()
  expect(terminate).toHaveBeenCalledOnce()
})
