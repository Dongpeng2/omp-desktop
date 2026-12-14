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
    <>
      <Workspace settings={settings} ko={ko} onChange={update} onTransfer={transfer} />
      {readOnly && (
        <div role="alert" className="persistence-warning">
          {ko
            ? "설정을 저장할 수 없습니다. 원본을 보존합니다. 설정 파일과 쓰기 권한을 확인한 뒤 다시 시작하세요."
            : "Settings cannot be saved. The original is preserved. Check the settings file and write access, then restart."}
        </div>
      )}
    </>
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
