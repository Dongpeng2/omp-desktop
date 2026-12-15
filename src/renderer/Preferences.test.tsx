// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, expect, test } from "vitest"
import { defaults } from "../shared/settings"
import { Preferences, Shortcuts } from "./Preferences"

afterEach(cleanup)

function SettingsView() {
  const [settings, setSettings] = useState(defaults)
  const props = {
    ko: settings.locale !== "en",
    settings,
    onChange: (patch: Partial<typeof settings>) =>
      setSettings((current) => ({ ...current, ...patch })),
  }
  return (
    <>
      <Preferences {...props} />
      <Shortcuts {...props} />
    </>
  )
}

test("R07-AC3 Windows 알림이 꺼져 있을 때는 소리를 내지 않고 다시 켤 때 이전 선택을 유지한다", async () => {
  const user = userEvent.setup()
  render(<SettingsView />)
  const desktop = screen.getByRole("checkbox", { name: "데스크톱 알림" }) as HTMLInputElement
  const sound = screen.getByRole("checkbox", { name: "알림 소리" }) as HTMLInputElement
  expect(desktop.checked).toBe(true)
  expect(sound.checked).toBe(false)
  await user.click(sound)
  await user.click(desktop)
  expect(sound.disabled).toBe(true)
  await user.click(desktop)
  expect(sound.disabled).toBe(false)
  expect(sound.checked).toBe(true)
  await user.selectOptions(screen.getByRole("combobox", { name: "언어" }), "en")
  expect(screen.getByRole("checkbox", { name: "Notification sound", checked: true })).toBeTruthy()
})

test("R01-AC3 자동 언어에서 영어와 한국어를 직접 선택할 수 있다", async () => {
  const user = userEvent.setup()
  render(<SettingsView />)
  const language = screen.getByRole("combobox", { name: "언어" })
  await user.selectOptions(language, "en")
  expect(screen.getByRole("option", { name: "English", selected: true })).toBeTruthy()
  await user.selectOptions(screen.getByRole("combobox", { name: "Language" }), "ko")
  expect(screen.getByRole("option", { name: "한국어", selected: true })).toBeTruthy()
})

test("R01-AC4 라이트·다크를 선택하고 다시 시스템 테마로 전환한다", async () => {
  const user = userEvent.setup()
  render(<SettingsView />)
  const theme = screen.getByRole("combobox", { name: "테마" })
  for (const label of ["라이트", "다크", "시스템"]) {
    await user.selectOptions(theme, label)
    expect(screen.getByRole("option", { name: label, selected: true })).toBeTruthy()
  }
})

test("R01-AC6 Tab으로 팔레트 단축키를 찾아 물리 키 조합으로 바꾼다", async () => {
  const user = userEvent.setup()
  render(<SettingsView />)
  await user.tab()
  await user.tab()
  await user.tab()
  expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "데스크톱 알림" }))
  await user.tab()
  expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "알림 소리" }))
  await user.tab()
  const palette = screen.getByRole("textbox", { name: "명령 팔레트", description: /Ctrl/ })
  expect(document.activeElement).toBe(palette)
  fireEvent.keyDown(palette, {
    key: "$",
    code: "Digit4",
    ctrlKey: true,
    shiftKey: true,
    altKey: true,
  })
  expect(screen.getByDisplayValue("Ctrl+Shift+Alt+4")).toBe(palette)
})

test("R01-AC6 IME 조합 중이거나 Meta 또는 불완전한 키 입력은 가로채지 않는다", () => {
  render(<SettingsView />)
  const field = screen.getByRole("textbox", { name: "오른쪽 패널" })
  for (const event of [
    { isComposing: true },
    { metaKey: true },
    { ctrlKey: false },
    { code: "" },
    { code: "ArrowDown" },
  ]) {
    expect(fireEvent.keyDown(field, { ctrlKey: true, code: "KeyS", ...event })).toBe(true)
    expect(screen.getByDisplayValue("Ctrl+Shift+B")).toBe(field)
  }
})

test("R01-AC6 충돌 명령을 알리고 기존 조합을 유지한 뒤 새 조합을 받는다", async () => {
  const user = userEvent.setup()
  render(<SettingsView />)
  const sidebar = screen.getByRole("textbox", { name: "왼쪽 패널" })
  await user.click(sidebar)
  await user.keyboard("{Control>}[Comma]{/Control}")
  expect(screen.getByRole("alert").textContent).toContain("설정")
  expect(screen.getByDisplayValue("Ctrl+B")).toBe(sidebar)
  await user.selectOptions(screen.getByRole("combobox", { name: "언어" }), "en")
  expect(screen.getByRole("alert").textContent).toContain("Settings")
  await user.click(screen.getByRole("textbox", { name: "Left panel" }))
  await user.keyboard("{Control>}[Backquote]{/Control}")
  expect(screen.getByRole("alert").textContent).toContain("Terminal")
  await user.keyboard("{Control>}[KeyP]{/Control}")
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByDisplayValue("Ctrl+P")).toBe(sidebar)
})
