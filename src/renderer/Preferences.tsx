import { useState } from "react"
import type { Action, Settings } from "../shared/settings"
import "./preferences.css"

export function actionNames(ko: boolean): Record<Action, string> {
  return {
    palette: ko ? "명령 팔레트" : "Command palette",
    settings: ko ? "설정" : "Settings",
    sidebar: ko ? "왼쪽 패널" : "Left panel",
    tools: ko ? "오른쪽 패널" : "Right panel",
    terminal: ko ? "터미널" : "Terminal",
  }
}

export function binding(event: KeyboardEvent): string | undefined {
  if (!event.ctrlKey || event.metaKey || event.isComposing) return
  const { code } = event
  let key: string
  if (code === "Comma") key = ","
  else if (code === "Backquote") key = "`"
  else if (/^(?:Key[A-Z]|Digit[0-9])$/.test(code)) key = code.slice(-1)
  else return
  return `Ctrl+${event.shiftKey ? "Shift+" : ""}${event.altKey ? "Alt+" : ""}${key}`
}

type Props = {
  ko: boolean
  settings: Settings
  onChange: (patch: Partial<Settings>) => void
}

export function Preferences({ ko, settings, onChange }: Props) {
  return (
    <>
      <section className="preferences">
        <h2>{ko ? "언어 및 외관" : "Language and appearance"}</h2>
        <label className="setting-row">
          {ko ? "언어" : "Language"}
          <select
            value={settings.locale}
            onChange={(event) => onChange({ locale: event.target.value as Settings["locale"] })}
          >
            <option value="auto">{ko ? "자동" : "Automatic"}</option>
            <option lang="ko" value="ko">
              한국어
            </option>
            <option lang="en" value="en">
              English
            </option>
          </select>
        </label>
        <label className="setting-row">
          {ko ? "테마" : "Theme"}
          <select
            value={settings.theme}
            onChange={(event) => onChange({ theme: event.target.value as Settings["theme"] })}
          >
            <option value="system">{ko ? "시스템" : "System"}</option>
            <option value="light">{ko ? "라이트" : "Light"}</option>
            <option value="dark">{ko ? "다크" : "Dark"}</option>
          </select>
        </label>
      </section>
      <section className="preferences">
        <h2>{ko ? "알림" : "Notifications"}</h2>
        <label className="setting-row">
          {ko ? "데스크톱 알림" : "Desktop notifications"}
          <input
            type="checkbox"
            checked={settings.notifications.desktop}
            onChange={(event) =>
              onChange({
                notifications: { ...settings.notifications, desktop: event.target.checked },
              })
            }
          />
        </label>
        <label className="setting-row">
          {ko ? "알림 소리" : "Notification sound"}
          <input
            type="checkbox"
            disabled={!settings.notifications.desktop}
            checked={settings.notifications.sound}
            onChange={(event) =>
              onChange({
                notifications: { ...settings.notifications, sound: event.target.checked },
              })
            }
          />
        </label>
      </section>
    </>
  )
}

export function Shortcuts({ ko, settings: { shortcuts }, onChange }: Props) {
  const [conflict, setConflict] = useState<{ action: Action; owner: Action }>()
  const names = actionNames(ko)
  const actions = Object.keys(names) as Action[]
  return (
    <section className="shortcuts">
      <p id="shortcut-help" className="hint">
        {ko
          ? "바꿀 항목에서 Ctrl과 영문자, 숫자, 쉼표 또는 백틱을 누르세요. Shift와 Alt도 함께 쓸 수 있습니다."
          : "Focus a shortcut and press Ctrl with a letter, digit, comma or backtick. You can add Shift or Alt."}
      </p>
      {actions.map((action) => {
        const owner = conflict?.action === action ? conflict.owner : undefined
        return (
          <div key={action}>
            <label className="setting-row">
              {names[action]}
              <span className="shortcut-field">
                <input
                  readOnly
                  aria-describedby={owner ? "shortcut-help shortcut-error" : "shortcut-help"}
                  value={shortcuts[action]}
                  onKeyDown={(event) => {
                    const next = binding(event.nativeEvent)
                    if (!next) return
                    event.preventDefault()
                    const used = actions.find((other) => shortcuts[other] === next)
                    setConflict(used && used !== action ? { action, owner: used } : undefined)
                    if (!used) onChange({ shortcuts: { ...shortcuts, [action]: next } })
                  }}
                />
                <span className="keycaps" aria-hidden="true">
                  {shortcuts[action].split("+").map((key) => (
                    <kbd key={key}>{key}</kbd>
                  ))}
                </span>
              </span>
            </label>
            {owner && (
              <p id="shortcut-error" role="alert" className="feedback">
                {ko
                  ? `${shortcuts[owner]} 조합은 ‘${names[owner]}’에서 사용 중입니다.`
                  : `${shortcuts[owner]} is already assigned to ${names[owner]}.`}
              </p>
            )}
          </div>
        )
      })}
    </section>
  )
}
