import { useLayoutEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import type { ErrorCode } from "../shared/ipc"
import type { Settings } from "../shared/settings"
import { Workspace } from "./Workspace"
import "./shell.css"

function App({
  initial,
}: {
  initial: { settings: Settings; revision: number; readOnly: boolean }
}) {
  const [settings, setSettings] = useState(initial.settings)
  const [readOnly, setReadOnly] = useState(initial.readOnly)
  const saved = useRef(Promise.resolve(initial.revision))
  const ko =
    settings.locale === "auto" ? /^ko(-|$)/i.test(navigator.language) : settings.locale === "ko"
  useLayoutEffect(() => {
    document.documentElement.lang = ko ? "ko" : "en"
    document.documentElement.dataset.theme = settings.theme
  }, [ko, settings.theme])
  function update(patch: Partial<Settings>) {
    setSettings((current) => ({ ...current, ...patch }))
    if (readOnly) return
    saved.current = saved.current
      .then(async (revision) => {
        if (revision < 0) return revision
        const result = await window.desktop.app.preferences({ revision, patch })
        if (!result.ok) throw new Error(result.error.code)
        return result.data.revision
      })
      .catch(() => {
        setReadOnly(true)
        return -1
      })
  }
  async function transfer(action: "import" | "export") {
    let result: ErrorCode | "applied" | "unchanged" | "exported" = "io"
    saved.current = saved.current
      .then(async (revision) => {
        if (revision < 0) return revision
        const reply = await window.desktop.app.settingsTransfer({ action, revision })
        if (!reply.ok) {
          result = reply.error.code
          return revision
        }
        if (reply.data.applied) setSettings(reply.data.settings)
        result = action === "export" ? "exported" : reply.data.applied ? "applied" : "unchanged"
        return reply.data.revision
      })
      .catch(() => {
        setReadOnly(true)
        return -1
      })
    await saved.current
    return result as ErrorCode | "applied" | "unchanged" | "exported"
  }
  return (
    <Workspace
      settings={settings}
      ko={ko}
      readOnly={readOnly}
      onChange={update}
      onTransfer={transfer}
    />
  )
}

const root = document.getElementById("root")
if (root) {
  window.desktop.app
    .snapshot()
    .then((result) => {
      if (!result.ok) throw new Error(result.error.code)
      createRoot(root).render(<App initial={result.data} />)
    })
    .catch(() => {
      root.textContent = navigator.language.startsWith("ko")
        ? "앱과 연결할 수 없습니다. 다시 시작하세요."
        : "Unable to connect. Restart the app."
    })
}
