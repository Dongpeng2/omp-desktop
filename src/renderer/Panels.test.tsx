// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { defaults } from "../shared/settings"
import { Panels } from "./Panels"

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1536)
  vi.stubGlobal("innerHeight", 960)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const content = {
  ko: true,
  left: "프로젝트",
  right: "변경 사항",
  terminal: "터미널",
  children: <textarea aria-label="대화" />,
}

test("R01-AC1 처음에는 왼쪽만 열리고, 패널을 전환해도 대화 초안은 유지된다", () => {
  const props = { ...content, onChange: vi.fn(), layout: defaults.layout }
  const { rerender } = render(<Panels {...props} />)
  expect(screen.getByText("프로젝트")).toBeTruthy()
  expect(screen.queryByText("변경 사항")).toBeNull()
  expect(screen.queryByText("터미널")).toBeNull()
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "요청" } })
  rerender(
    <Panels {...props} layout={{ ...defaults.layout, left: false, right: true, terminal: true }} />,
  )
  expect(screen.queryByText("프로젝트")).toBeNull()
  expect(screen.getByText("변경 사항")).toBeTruthy()
  expect(screen.getByText("터미널")).toBeTruthy()
  expect(screen.getByDisplayValue("요청")).toBeTruthy()
})

const expanded = { ...defaults.layout, right: true, terminal: true }

function boundary(name: string) {
  return screen.getByRole("separator", { name })
}

test("R01-AC2 방향키는 각 경계를 화면에서 해당 방향으로 옮긴다", () => {
  const onChange = vi.fn()
  render(<Panels {...content} layout={expanded} onChange={onChange} />)
  const left = boundary("왼쪽 패널 너비")
  const right = boundary("오른쪽 패널 너비")
  const bottom = boundary("터미널 높이")
  for (const handle of [left, right, bottom]) {
    expect(handle.tabIndex).toBe(0)
  }
  fireEvent.keyDown(left, { key: "ArrowRight" })
  fireEvent.keyDown(right, { key: "ArrowRight" })
  fireEvent.keyDown(bottom, { key: "ArrowUp" })
  expect(onChange.mock.calls).toEqual([
    [{ leftWidth: 280 }],
    [{ rightWidth: 438 }],
    [{ terminalHeight: 248 }],
  ])
})

test("R01-AC2 드래그 중에는 미리 보고 놓을 때 마지막 정수 크기만 한 번 저장한다", () => {
  const onChange = vi.fn()
  render(<Panels {...content} ko={false} layout={expanded} onChange={onChange} />)
  const right = boundary("Right panel width")
  fireEvent.pointerDown(right, { pointerId: 1, clientX: 700 })
  fireEvent.pointerMove(right, { pointerId: 1, clientX: 686 })
  expect(right.getAttribute("aria-valuenow")).toBe("460")
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.pointerUp(right, { pointerId: 1, clientX: 660.3 })
  expect(onChange.mock.calls).toEqual([[{ rightWidth: 486 }]])
})

test("R01-AC2 드래그 취소 시 미리 보기를 되돌리고 이후 포인터를 놓아도 저장하지 않는다", () => {
  const onChange = vi.fn()
  render(<Panels {...content} ko={false} layout={expanded} onChange={onChange} />)
  const bottom = boundary("Terminal height")
  for (const cancel of [
    () => fireEvent.pointerCancel(bottom, { pointerId: 1 }),
    () => fireEvent.keyDown(bottom, { key: "Escape" }),
  ]) {
    fireEvent.pointerDown(bottom, { pointerId: 1, clientY: 500 })
    fireEvent.pointerMove(bottom, { pointerId: 1, clientY: 476 })
    expect(bottom.getAttribute("aria-valuenow")).toBe("264")
    cancel()
    expect(bottom.getAttribute("aria-valuenow")).toBe("240")
    fireEvent.pointerUp(bottom, { pointerId: 1, clientY: 450 })
    expect(onChange).not.toHaveBeenCalled()
  }
})

test("R01-AC2 창을 줄여도 경계와 입력 공간을 남기고 다시 넓히면 원래 크기를 복원한다", () => {
  const onChange = vi.fn()
  render(<Panels {...content} ko={false} layout={expanded} onChange={onChange} />)
  const left = boundary("Left panel width")
  const right = boundary("Right panel width")
  const bottom = boundary("Terminal height")
  const sizes = () =>
    [left, right, bottom].map((handle) => Number(handle.getAttribute("aria-valuenow")))
  expect(sizes()).toEqual([272, 446, 240])
  vi.stubGlobal("innerWidth", 640)
  vi.stubGlobal("innerHeight", 440)
  fireEvent(window, new Event("resize"))
  const [widthLeft = 0, widthRight = 0, height] = sizes()
  expect(widthLeft).toBeGreaterThanOrEqual(200)
  expect(widthRight).toBeGreaterThanOrEqual(300)
  expect(widthLeft + widthRight).toBeLessThan(640)
  expect(height).toBe(120)
  fireEvent.keyDown(bottom, { key: "ArrowUp" })
  vi.stubGlobal("innerWidth", 1536)
  vi.stubGlobal("innerHeight", 960)
  fireEvent(window, new Event("resize"))
  expect(sizes()).toEqual([272, 446, 240])
  expect(onChange).not.toHaveBeenCalled()
})

test("R01-AC2 드래그 도중 창 크기가 바뀌면 이전 좌표로 너비를 덮어쓰지 않는다", () => {
  const onChange = vi.fn()
  render(<Panels {...content} layout={expanded} onChange={onChange} />)
  const left = boundary("왼쪽 패널 너비")
  fireEvent.pointerDown(left, { pointerId: 1, clientX: 272 })
  fireEvent.pointerMove(left, { pointerId: 1, clientX: 400 })
  expect(left.getAttribute("aria-valuenow")).toBe("400")
  vi.stubGlobal("innerWidth", 640)
  fireEvent(window, new Event("resize"))
  expect(left.getAttribute("aria-valuenow")).toBe("272")
  fireEvent.pointerUp(left, { pointerId: 1, clientX: 220 })
  expect(onChange).not.toHaveBeenCalled()
})
