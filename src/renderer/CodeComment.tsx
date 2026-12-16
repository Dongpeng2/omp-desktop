import { useState } from "react"
import { codeLocation } from "../shared/code-comment"
import type { CodeSelection } from "../shared/files"
import { displayPath } from "./file-name"
import { Modal } from "./Palette"
import type { useDraft } from "./useDraft"
import "./plan-dialog.css"

function reason(code: string | undefined, ko: boolean, uncertain: boolean) {
  if (uncertain) {
    if (code === "conflict")
      return ko
        ? "저장된 초안과 일치하지 않습니다. 입력과 의견을 유지했습니다."
        : "The saved draft doesn't match. Your input and comment are unchanged."
    return ko
      ? "저장 응답을 확인하지 못했습니다. 다시 추가하지 않고 저장 상태만 확인합니다."
      : "Save unconfirmed. Check the saved draft without adding the code again."
  }
  switch (code) {
    case "disconnected":
      return ko
        ? "연결이 끊겨 초안에 추가하지 않았습니다."
        : "Disconnected. Nothing was added to the draft."
    case "timeout":
      return ko
        ? "확인 시간이 지나 초안에 추가하지 않았습니다."
        : "Review timed out. Nothing was added to the draft."
    case "cancelled":
      return ko ? "초안에 추가하지 않았습니다." : "Not added to the draft."
    case "stale":
    case "conflict":
      return ko
        ? "파일이나 초안이 바뀌었습니다. 원문을 다시 선택하세요."
        : "The source or draft changed. Select the code again."
    case "denied":
      return ko
        ? "공유할 수 없는 파일이나 내용이 있습니다. 경로와 민감한 정보, 명령 형식을 확인하세요."
        : "Cannot share this file or text. Check the path, private data and command syntax."
    case "busy":
      return ko
        ? "진행 중인 작업이 끝난 뒤 다시 시도하세요."
        : "Wait for the current operation to finish."
    case "invalid":
    case "unsupported":
      return ko
        ? "선택 위치와 내용의 길이를 확인하세요."
        : "Check the selection and the length of the text."
    default:
      return ko
        ? "초안을 확인할 수 없습니다. 대화 연결과 파일을 확인하세요."
        : "Could not verify the draft. Check the chat connection and file."
  }
}

export function CodeComment({
  ko,
  code,
  chat,
  draft,
  ready,
  onClose,
}: {
  ko: boolean
  code: CodeSelection
  chat: string
  draft: Pick<ReturnType<typeof useDraft>, "commentState" | "addComment" | "checkComment">
  ready: boolean
  onClose: () => void
}) {
  const [comment, setComment] = useState("")
  const [composing, setComposing] = useState(false)
  const [error, setError] = useState<string>()
  const title = ko ? "코드에 의견 달기" : "Comment on code"
  const pending = draft.commentState === "pending"
  const uncertain = draft.commentState === "uncertain"
  const locked = pending || uncertain
  async function review() {
    setError(undefined)
    try {
      if (uncertain) {
        if ((await draft.checkComment()) === "unchanged") {
          setError("cancelled")
          return
        }
      } else {
        await draft.addComment({ ...code, comment })
      }
      onClose()
    } catch (error) {
      setError(error instanceof Error ? error.message : "disconnected")
    }
  }
  return (
    <Modal
      className="plan-dialog code-comment"
      title={title}
      onClose={(event) => {
        event.preventDefault()
        if (!locked && !composing) onClose()
      }}
      onKeyDown={(event) => {
        if (event.ctrlKey && event.code === "KeyS") event.preventDefault()
        if (
          event.key === "Escape" &&
          (composing || event.nativeEvent.isComposing || event.keyCode === 229)
        )
          event.preventDefault()
      }}
    >
      <header>
        <h2>{title}</h2>
        <bdi className="hint truncate" title={chat}>
          {chat}
        </bdi>
      </header>
      <div className="plan-editor">
        <bdi className="hint">{displayPath(codeLocation(code))}</bdi>
        <pre>{code.range.expected}</pre>
        <label>
          {ko ? "수정 요청" : "Requested change"}
          <textarea
            rows={2}
            spellCheck={false}
            readOnly={locked}
            value={comment}
            onChange={(event) => {
              setComment(event.currentTarget.value)
              setError(undefined)
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
          />
        </label>
      </div>
      <footer>
        {uncertain || error ? (
          <p role={error === "cancelled" && !uncertain ? "status" : "alert"} className="feedback">
            {reason(error, ko, uncertain)}
          </p>
        ) : (
          <p className="hint" role="status">
            {!ready && !pending
              ? ko
                ? "연결된 대화가 준비되면 추가할 수 있습니다."
                : "Wait for the connected chat to be ready."
              : ko
                ? "확인 후 현재 초안에만 추가합니다. 메시지는 전송하지 않습니다."
                : "After review, add to this draft without sending a message."}
          </p>
        )}
        <div className="actions">
          <button type="button" disabled={locked || composing} onClick={onClose}>
            {ko ? "취소" : "Cancel"}
          </button>
          <button
            type="button"
            className="primary"
            onClick={review}
            disabled={pending || composing || (!uncertain && (!ready || !comment.trim()))}
          >
            {pending
              ? ko
                ? "확인 중…"
                : "Checking…"
              : uncertain
                ? ko
                  ? "저장 상태 확인"
                  : "Check saved draft"
                : ko
                  ? "초안 검토"
                  : "Review draft"}
          </button>
        </div>
      </footer>
    </Modal>
  )
}
