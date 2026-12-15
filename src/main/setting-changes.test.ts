import { expect, test } from "vitest"
import { defaults, type Settings } from "../shared/settings"
import { settingChanges } from "./setting-changes"

const imported: Settings = {
  schemaVersion: 1,
  locale: "en",
  theme: "dark",
  layout: {
    left: false,
    right: true,
    terminal: true,
    leftWidth: 300,
    rightWidth: 550,
    terminalHeight: 320,
    tab: "files",
    bounds: { x: -1280, y: 0, width: 1280, height: 720 },
  },
  shortcuts: {
    palette: "Ctrl+Shift+P",
    settings: "Ctrl+Alt+,",
    sidebar: "Ctrl+1",
    tools: "Ctrl+2",
    terminal: "Ctrl+Shift+Alt+`",
  },
  notifications: { desktop: false, sound: true },
  updateChannel: "beta",
}

test("R15-AC2 설정 가져오기에서 창 위치 추가와 단축키 다섯 개를 포함한 변경 전후를 표시한다", () => {
  expect(settingChanges(defaults, imported, true)).toEqual([
    { label: "언어", value: "자동 → English" },
    { label: "테마", value: "시스템 → 다크" },
    { label: "왼쪽 패널", value: "열림 → 닫힘" },
    { label: "오른쪽 패널", value: "닫힘 → 열림" },
    { label: "터미널", value: "닫힘 → 열림" },
    { label: "왼쪽 패널 너비", value: "272 → 300" },
    { label: "오른쪽 패널 너비", value: "446 → 550" },
    { label: "터미널 높이", value: "240 → 320" },
    { label: "오른쪽 패널 탭", value: "변경 사항 → 파일" },
    { label: "창 X", value: "미지정 → -1280" },
    { label: "창 Y", value: "미지정 → 0" },
    { label: "창 너비", value: "미지정 → 1280" },
    { label: "창 높이", value: "미지정 → 720" },
    { label: "명령 팔레트 단축키", value: "Ctrl+K → Ctrl+Shift+P" },
    { label: "설정 단축키", value: "Ctrl+, → Ctrl+Alt+," },
    { label: "왼쪽 패널 단축키", value: "Ctrl+B → Ctrl+1" },
    { label: "오른쪽 패널 단축키", value: "Ctrl+Shift+B → Ctrl+2" },
    { label: "터미널 단축키", value: "Ctrl+` → Ctrl+Shift+Alt+`" },
    { label: "데스크톱 알림", value: "켜짐 → 꺼짐" },
    { label: "알림 소리", value: "꺼짐 → 켜짐" },
    { label: "업데이트 채널", value: "안정판 → 베타" },
  ])
})

test("R15-AC2 창 위치와 크기가 사라지면 각 기존 값과 미지정을 함께 표시한다", () => {
  const next = { ...imported, layout: { ...imported.layout, bounds: undefined } }
  expect(settingChanges(imported, next, false)).toEqual([
    { label: "Window X", value: "-1280 → Not set" },
    { label: "Window Y", value: "0 → Not set" },
    { label: "Window width", value: "1280 → Not set" },
    { label: "Window height", value: "720 → Not set" },
  ])
})

test("R15-AC2 기존 창 위치와 키 조합 중 바뀐 값만 표시한다", () => {
  const next = {
    ...imported,
    layout: { ...imported.layout, bounds: { x: 0, y: 0, width: 1280, height: 720 } },
    shortcuts: { ...imported.shortcuts, tools: "Ctrl+Shift+2" },
  }
  expect(settingChanges(imported, next, false)).toEqual([
    { label: "Window X", value: "-1280 → 0" },
    { label: "Right panel shortcut", value: "Ctrl+2 → Ctrl+Shift+2" },
  ])
})

test("R15-AC2 TODO를 선택한 설정의 가져오기와 되돌리기에서 탭 이름을 비교한다", () => {
  const selected: Settings = { ...defaults, layout: { ...defaults.layout, tab: "todo" } }
  expect(settingChanges(defaults, selected, true)).toEqual([
    { label: "오른쪽 패널 탭", value: "변경 사항 → TODO" },
  ])
  expect(settingChanges(selected, defaults, false)).toEqual([
    { label: "Right panel tab", value: "TODO → Changes" },
  ])
})
