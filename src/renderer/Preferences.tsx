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

export function Preferences({
  ko,
  settings,
  onChange,
}: {
  ko: boolean
  settings: Settings
  onChange: (patch: Partial<Settings>) => void
}) {
  const [conflict, setConflict] = useState<Action>()
  const names = actionNames(ko)
  const actions = Object.keys(names) as Action[]
  return (
    <div className="preferences text-sm">
      <p>{ko ? "모든 프로젝트에 적용됩니다." : "Applies to all projects."}</p>
      <label>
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
      <label>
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
      <fieldset className="mt-4">
        <legend className="font-semibold">{ko ? "단축키" : "Shortcuts"}</legend>
        <p id="shortcut-help">
          {ko
            ? "Tab이나 클릭으로 항목을 선택한 뒤 Ctrl과 영문자, 숫자, 쉼표 또는 백틱을 누르세요. Shift와 Alt도 함께 쓸 수 있습니다."
            : "Tab to or click a field, then press Ctrl with a letter, number, comma or backtick. Add Shift or Alt as needed."}
        </p>
        {conflict && (
          <div role="alert" className="text-(--error)">
            {ko
              ? `‘${names[conflict]}’에 이미 지정된 단축키입니다: ${settings.shortcuts[conflict]}`
              : `${settings.shortcuts[conflict]} is already assigned to ${names[conflict]}.`}
          </div>
        )}
        {actions.map((action) => (
          <label key={action}>
            {names[action]}
            <input
              readOnly
              aria-describedby="shortcut-help"
              value={settings.shortcuts[action]}
              onKeyDown={(event) => {
                const next = binding(event.nativeEvent)
                if (!next) return
                event.preventDefault()
                const owner = actions.find((other) => settings.shortcuts[other] === next)
                setConflict(owner === action ? undefined : owner)
                if (!owner) onChange({ shortcuts: { ...settings.shortcuts, [action]: next } })
              }}
            />
          </label>
        ))}
      </fieldset>
    </div>
  )
}
