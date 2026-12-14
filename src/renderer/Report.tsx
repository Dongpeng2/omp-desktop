import { useEffect, useEffectEvent, useState } from "react"

export function Report({ ko }: { ko: boolean }) {
  const [preview, setPreview] = useState<{ reportId: string; report: string }>()
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>()
  const [pending, setPending] = useState(false)
  async function show(action: "view" | "copy" | "save") {
    setFeedback(undefined)
    setPending(true)
    try {
      const result = await window.desktop.app.diagnostics(
        action === "view" ? { action } : { action, reportId: preview?.reportId ?? "" },
      )
      if (!result.ok) {
        if (result.error.code !== "cancelled")
          setFeedback({
            error: true,
            text:
              result.error.code === "conflict"
                ? ko
                  ? "다른 파일 이름으로 저장하세요."
                  : "Choose a new filename."
                : ko
                  ? "권한을 확인하고 새로 고침 후 다시 시도하세요."
                  : "Check permissions, refresh and retry.",
          })
        return
      }
      if (action === "view") setPreview(result.data)
      else
        setFeedback({
          error: false,
          text:
            action === "copy"
              ? ko
                ? "복사했습니다."
                : "Copied."
              : ko
                ? "저장했습니다."
                : "Saved.",
        })
    } catch {
      setFeedback({
        error: true,
        text: ko ? "진단 센터 연결이 끊겼습니다." : "Diagnostics disconnected.",
      })
    } finally {
      setPending(false)
    }
  }
  const refresh = useEffectEvent(() => show("view"))
  useEffect(() => {
    void refresh()
  }, [])
  return (
    <div className="report">
      <div className="actions">
        <h2>{ko ? "보고서 미리보기" : "Report preview"}</h2>
        <button type="button" className="ml-auto" disabled={pending} onClick={() => show("view")}>
          {ko ? "새로 고침" : "Refresh"}
        </button>
      </div>
      <p className="hint">
        {ko
          ? "진단은 이 기기에만 저장됩니다. 경로, 대화와 인증 정보는 포함하지 않습니다."
          : "Diagnostics stay on this device. Paths, conversations and credentials are excluded."}
      </p>
      <textarea
        aria-label={ko ? "보고서 미리보기" : "Report preview"}
        readOnly
        spellCheck={false}
        value={preview?.report ?? ""}
      />
      <div className="actions">
        <button
          type="button"
          className="secondary"
          disabled={pending || !preview}
          onClick={() => show("copy")}
        >
          {ko ? "보고서 복사" : "Copy report"}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={pending || !preview}
          onClick={() => show("save")}
        >
          {ko ? "보고서 저장" : "Save report"}
        </button>
      </div>
      {pending && (
        <p role="status" className="hint">
          {ko ? "처리 중…" : "Working…"}
        </p>
      )}
      {feedback && (
        <p className="feedback" role={feedback.error ? "alert" : "status"}>
          {feedback.text}
        </p>
      )}
    </div>
  )
}
