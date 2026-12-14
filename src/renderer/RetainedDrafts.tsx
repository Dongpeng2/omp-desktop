import { useEffect, useState } from "react"
import type { RetainedDraft } from "../shared/files"
import { displayPath } from "./file-name"
import { failure, value } from "./useSessions"

export function RetainedDrafts({ ko }: { ko: boolean }) {
  const [items, setItems] = useState<RetainedDraft[]>()
  const [notice, setNotice] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [next, setNext] = useState<string>()
  const [request, setRequest] = useState<{ cursor?: string }>({})
  const { cursor } = request
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    setFailed(false)
    void value(window.desktop.files.retained(request)).then(
      (page) => {
        if (!active) return
        if (!page.items.length && request.cursor) {
          setRequest({})
          return
        }
        setItems(page.items)
        setNext(page.next)
      },
      () => {
        if (active) setFailed(true)
      },
    )
    return () => {
      active = false
    }
  }, [request])
  async function check({ draftId, revision }: RetainedDraft) {
    setNotice(undefined)
    setBusy(true)
    try {
      const result = await value(window.desktop.files.review({ draftId, revision }))
      if (result === "open")
        setNotice(
          ko
            ? "파일 탭에서 이 편집본을 열어 저장하거나 폐기하세요."
            : "Open this draft in Files to save or discard it.",
        )
      else setNotice(ko ? "편집본을 폐기했습니다." : "Draft discarded.")
    } catch (error) {
      const code = failure(error)
      setNotice(
        code === "cancelled"
          ? ko
            ? "편집본을 유지했습니다."
            : "Draft kept."
          : code === "stale"
            ? ko
              ? "항목이 바뀌었거나 다른 작업 위치입니다. 원래 위치를 선택하고 확인하세요."
              : "The entry changed or a different workspace is selected. Select the original workspace and review again."
            : code === "busy"
              ? ko
                ? "진행 중인 작업을 마치고 다시 확인하세요."
                : "Finish the current task and review again."
              : ko
                ? "편집본을 확인하지 못했습니다. 원래 PC와 Windows 사용자로 다시 시도하세요."
                : "Could not review this draft. Retry with the original PC and Windows account.",
      )
    } finally {
      setBusy(false)
      setRequest({ cursor })
    }
  }
  if (failed)
    return (
      <section>
        <p role="alert">
          {ko ? "보관한 편집본을 확인하지 못했습니다." : "Could not check saved drafts."}
        </p>
        <button type="button" onClick={() => setRequest({ cursor })}>
          {ko ? "다시 시도" : "Try again"}
        </button>
      </section>
    )
  if (items?.length === 0 && !notice) return null
  return (
    <section aria-busy={busy}>
      <h3>{ko ? "보관한 편집본" : "Saved drafts"}</h3>
      {items === undefined ? (
        <p role="status" className="hint">
          {ko ? "편집본 확인 중…" : "Checking drafts…"}
        </p>
      ) : (
        items.length > 0 && (
          <>
            <p className="hint">
              {ko
                ? "업데이트 전에 편집본을 저장하거나 검토하세요. 위치와 파일명은 보관 당시의 기록입니다."
                : "Save or review these drafts before updating. Locations and filenames are from when they were saved."}
            </p>
            {items.map((item) => {
              const path = displayPath(item.relativePath)
              return (
                <div key={item.draftId} className="setting-row">
                  <div className="min-w-0 flex-1">
                    <bdi>{path}</bdi>
                    <div className="hint">
                      <bdi>{displayPath(item.project)}</bdi> ·{" "}
                      {new Date(item.updatedAt).toLocaleString(ko ? "ko-KR" : "en-US")}
                      {item.retired && (ko ? " · 이전 작업 위치" : " · Former workspace")}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    aria-label={(ko ? "편집본 확인: " : "Review draft: ") + path}
                    onClick={() => check(item)}
                  >
                    {ko ? "확인" : "Review"}
                  </button>
                </div>
              )
            })}
            {(next || cursor) && (
              <div className="actions justify-end">
                {cursor && (
                  <button type="button" disabled={busy} onClick={() => setRequest({})}>
                    {ko ? "처음으로" : "First page"}
                  </button>
                )}
                {next && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setRequest({ cursor: next })}
                  >
                    {ko ? "다음" : "Next"}
                  </button>
                )}
              </div>
            )}
          </>
        )
      )}
      {notice && (
        <p role="status" className="hint">
          {notice}
        </p>
      )}
    </section>
  )
}
