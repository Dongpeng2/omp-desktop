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
  expect(settingChanges(defaults, imported, true)).toBe(`언어: 자동 → English
테마: 시스템 → 다크
왼쪽 패널: 열림 → 닫힘
오른쪽 패널: 닫힘 → 열림
터미널: 닫힘 → 열림
왼쪽 패널 너비: 272 → 300
오른쪽 패널 너비: 446 → 550
터미널 높이: 240 → 320
오른쪽 패널 탭: 변경 사항 → 파일
창 X: 미지정 → -1280
창 Y: 미지정 → 0
창 너비: 미지정 → 1280
창 높이: 미지정 → 720
명령 팔레트 단축키: Ctrl+K → Ctrl+Shift+P
설정 단축키: Ctrl+, → Ctrl+Alt+,
왼쪽 패널 단축키: Ctrl+B → Ctrl+1
오른쪽 패널 단축키: Ctrl+Shift+B → Ctrl+2
터미널 단축키: Ctrl+\` → Ctrl+Shift+Alt+\`
데스크톱 알림: 켜짐 → 꺼짐
알림 소리: 꺼짐 → 켜짐
업데이트 채널: 안정판 → 베타`)
})

test("R15-AC2 창 위치와 크기가 사라지면 각 기존 값과 미지정을 함께 표시한다", () => {
  const next = { ...imported, layout: { ...imported.layout, bounds: undefined } }
  expect(settingChanges(imported, next, false)).toBe(`Window X: -1280 → Not set
Window Y: 0 → Not set
Window width: 1280 → Not set
Window height: 720 → Not set`)
})

test("R15-AC2 기존 창 위치와 키 조합 중 바뀐 값만 표시한다", () => {
  const next = {
    ...imported,
    layout: { ...imported.layout, bounds: { x: 0, y: 0, width: 1280, height: 720 } },
    shortcuts: { ...imported.shortcuts, tools: "Ctrl+Shift+2" },
  }
  expect(settingChanges(imported, next, false)).toBe(`Window X: -1280 → 0
Right panel shortcut: Ctrl+2 → Ctrl+Shift+2`)
})
