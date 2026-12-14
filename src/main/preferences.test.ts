import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { defaults } from "../shared/settings"
import { Preferences } from "./preferences"

function settingsPath() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-settings-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, "settings.json")
}

test("R17-AC2 채널 변경은 실제 저장 성공 뒤에 한 번만 기존 제안을 무효화한다", () => {
  const path = settingsPath()
  const channels: string[] = []
  const prefs = new Preferences(path, (channel) => {
    expect(new Preferences(path).current.settings.updateChannel).toBe(channel)
    channels.push(channel)
  })
  expect(prefs.update(prefs.current.revision, { updateChannel: "beta" })).toBeUndefined()
  expect(
    prefs.update(prefs.current.revision, { theme: "dark", updateChannel: "beta" }),
  ).toBeUndefined()
  expect(channels).toEqual(["beta"])
  writeFileSync(path, JSON.stringify(defaults))
  expect(prefs.update(prefs.current.revision, { updateChannel: "stable" })).toBe("conflict")
  expect(channels).toEqual(["beta"])
})

test("R01-AC2/3/4/6 · R15-AC1 첫 설정과 종료 시 창 위치를 저장해 다시 연다", () => {
  const path = settingsPath()
  const prefs = new Preferences(path)
  const first = prefs.current
  expect(first.settings).toEqual(defaults)
  expect(first.readOnly).toBe(false)
  const shortcuts = { ...first.settings.shortcuts, palette: "Ctrl+P" }
  expect(prefs.update(first.revision, { locale: "en", theme: "dark", shortcuts })).toBeUndefined()
  const layout = {
    ...prefs.current.settings.layout,
    left: false,
    leftWidth: 360,
    right: true,
    rightWidth: 510,
    bounds: { x: -920, y: 20, width: 860, height: 680 },
  }
  expect(prefs.update(prefs.current.revision, { layout })).toBeUndefined()
  expect(new Preferences(path).current.settings).toEqual({
    ...defaults,
    locale: "en",
    theme: "dark",
    shortcuts,
    layout,
  })
})

test.each([
  ["손상", "{"],
  ["신버전", JSON.stringify({ ...defaults, schemaVersion: 2 })],
  ["비허용 필드", JSON.stringify({ ...defaults, trusted: true })],
  ["크기 초과", JSON.stringify(defaults).padEnd(1024 * 1024)],
])("R15-AC1/2 %s 설정은 종료 시에도 원본을 보존한다", (_, original) => {
  const path = settingsPath()
  writeFileSync(path, original)
  const prefs = new Preferences(path)
  const before = prefs.current
  expect(before.readOnly).toBe(true)
  expect(prefs.update(before.revision, { layout: defaults.layout })).toBe("io")
  expect(prefs.current).toEqual(before)
  expect(readFileSync(path, "utf8")).toBe(original)
})

test("R15-AC1 오래된 창의 요청으로 최근 변경을 덮어쓰지 않는다", () => {
  const path = settingsPath()
  const prefs = new Preferences(path)
  const { revision } = prefs.current
  expect(prefs.update(revision, { theme: "dark" })).toBeUndefined()
  const latest = prefs.current
  expect(prefs.update(revision, { theme: "light" })).toBe("stale")
  expect(prefs.current).toEqual(latest)
  expect(new Preferences(path).current.settings.theme).toBe("dark")
})

test.each([
  ["버전", { theme: "light", schemaVersion: 1 }],
  ["신뢰 승인", { theme: "light", trusted: true }],
  [
    "레이아웃 속 경로",
    { theme: "light", layout: { ...defaults.layout, projectPath: "workspace" } },
  ],
  ["배열", []],
  ["null", null],
])("R15-AC2 설정 변경에 %s 포함 시 일부도 반영하지 않는다", (_, patch) => {
  const path = settingsPath()
  const prefs = new Preferences(path)
  const before = prefs.current
  expect(prefs.update(before.revision, patch as Parameters<Preferences["update"]>[1])).toBe(
    "invalid",
  )
  expect(prefs.current).toEqual(before)
  expect(new Preferences(path).current.settings).toEqual(before.settings)
})

test("R01-AC6 단축키 충돌은 구분해서 알리고 기존 배정을 유지한다", () => {
  const path = settingsPath()
  const prefs = new Preferences(path)
  const shortcuts = { ...defaults.shortcuts, palette: "Ctrl+P" }
  expect(prefs.update(prefs.current.revision, { shortcuts })).toBeUndefined()
  const before = prefs.current
  expect(
    prefs.update(before.revision, {
      shortcuts: { ...shortcuts, settings: "Ctrl+P" },
    }),
  ).toBe("conflict")
  expect(prefs.current).toEqual(before)
  expect(new Preferences(path).current.settings.shortcuts).toEqual(shortcuts)
})

test.each(["편집", "삭제", "생성"])("R15-AC1 외부에서 %s한 설정에 덮어쓰지 않는다", (change) => {
  const path = settingsPath()
  if (change !== "생성") writeFileSync(path, JSON.stringify({ ...defaults, locale: "ko" }))
  const prefs = new Preferences(path)
  const before = prefs.current
  const external = JSON.stringify({ ...defaults, locale: "en" })
  if (change === "삭제") rmSync(path)
  else writeFileSync(path, external)
  const files = readdirSync(dirname(path))

  expect(prefs.update(before.revision, { theme: "dark" })).toBe("conflict")
  expect(prefs.current).toEqual({ ...before, readOnly: true })
  expect(prefs.update(before.revision, { layout: defaults.layout })).toBe("io")
  expect(readdirSync(dirname(path))).toEqual(files)
  if (change === "삭제") expect(existsSync(path)).toBe(false)
  else expect(readFileSync(path, "utf8")).toBe(external)
})

test("R15-AC1 저장 중 경로를 읽지 못하면 변경을 확정하지 않고 재실행 시에도 보호한다", () => {
  const path = settingsPath()
  const prefs = new Preferences(path)
  const before = prefs.current
  mkdirSync(path)
  const files = readdirSync(dirname(path))
  expect(prefs.update(before.revision, { locale: "en" })).toBe("io")
  expect(prefs.current).toEqual({ ...before, readOnly: true })
  expect(readdirSync(dirname(path))).toEqual(files)
  expect(new Preferences(path).current.readOnly).toBe(true)
})
