import type { ConsentField } from "../shared/consent"
import type { Action, Settings } from "../shared/settings"

type Value = string | number | undefined

export function settingChanges(current: Settings, next: Settings, ko: boolean) {
  const rows: ConsentField[] = []
  const unset = ko ? "미지정" : "Not set"
  function row(label: string, before: Value, after: Value) {
    if (before !== after) rows.push({ label, value: `${before ?? unset} → ${after ?? unset}` })
  }

  const language = { auto: ko ? "자동" : "Automatic", ko: "한국어", en: "English" }
  const theme = {
    system: ko ? "시스템" : "System",
    light: ko ? "라이트" : "Light",
    dark: ko ? "다크" : "Dark",
  }
  row(ko ? "언어" : "Language", language[current.locale], language[next.locale])
  row(ko ? "테마" : "Theme", theme[current.theme], theme[next.theme])

  const left = ko ? "왼쪽 패널" : "Left panel"
  const right = ko ? "오른쪽 패널" : "Right panel"
  const terminal = ko ? "터미널" : "Terminal"
  const open = ko ? "열림" : "Open"
  const closed = ko ? "닫힘" : "Closed"
  const tab = {
    changes: ko ? "변경 사항" : "Changes",
    files: ko ? "파일" : "Files",
    agents: ko ? "에이전트" : "Agents",
    todo: "TODO",
  }
  const a = current.layout
  const b = next.layout
  row(left, a.left ? open : closed, b.left ? open : closed)
  row(right, a.right ? open : closed, b.right ? open : closed)
  row(terminal, a.terminal ? open : closed, b.terminal ? open : closed)
  row(ko ? "왼쪽 패널 너비" : "Left panel width", a.leftWidth, b.leftWidth)
  row(ko ? "오른쪽 패널 너비" : "Right panel width", a.rightWidth, b.rightWidth)
  row(ko ? "터미널 높이" : "Terminal height", a.terminalHeight, b.terminalHeight)
  row(ko ? "오른쪽 패널 탭" : "Right panel tab", tab[a.tab], tab[b.tab])
  row(ko ? "창 X" : "Window X", a.bounds?.x, b.bounds?.x)
  row(ko ? "창 Y" : "Window Y", a.bounds?.y, b.bounds?.y)
  row(ko ? "창 너비" : "Window width", a.bounds?.width, b.bounds?.width)
  row(ko ? "창 높이" : "Window height", a.bounds?.height, b.bounds?.height)

  function shortcut(action: Action, label: string) {
    row(`${label} ${ko ? "단축키" : "shortcut"}`, current.shortcuts[action], next.shortcuts[action])
  }
  shortcut("palette", ko ? "명령 팔레트" : "Command palette")
  shortcut("settings", ko ? "설정" : "Settings")
  shortcut("sidebar", left)
  shortcut("tools", right)
  shortcut("terminal", terminal)

  const on = ko ? "켜짐" : "On"
  const off = ko ? "꺼짐" : "Off"
  row(
    ko ? "데스크톱 알림" : "Desktop notifications",
    current.notifications.desktop ? on : off,
    next.notifications.desktop ? on : off,
  )
  row(
    ko ? "알림 소리" : "Notification sound",
    current.notifications.sound ? on : off,
    next.notifications.sound ? on : off,
  )
  const channel = { stable: ko ? "안정판" : "Stable", beta: ko ? "베타" : "Beta" }
  row(
    ko ? "업데이트 채널" : "Update channel",
    channel[current.updateChannel],
    channel[next.updateChannel],
  )
  return rows
}
