import { useEffect, useRef, useState } from "react"
import {
  type AgentDefinitionBody,
  type AgentDefinitionDiff,
  type AgentSummary,
  validAgentText,
} from "../shared/agent-definitions"
import type { ErrorCode } from "../shared/ipc"
import { Close, Modal } from "./Palette"

export type DraftSource = Pick<
  Extract<AgentSummary, { name: string }>,
  "id" | "name" | "description" | "scope"
> &
  AgentDefinitionBody

function difference(ko: boolean, title: string, delta: { removed: string; added: string }) {
  return (
    <section className="mt-3">
      <h2>{title}</h2>
      {(["removed", "added"] as const).map((key) => (
        <div
          key={key}
          className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-2 border-s-2 border-(--line) ps-2"
        >
          <span className="hint">
            {key === "removed" ? (ko ? "이전" : "Before") : ko ? "이후" : "After"}
          </span>
          <pre className="min-w-0 whitespace-pre-wrap wrap-anywhere" dir="auto">
            {delta[key] || (ko ? "(빈 값)" : "(empty)")}
          </pre>
        </div>
      ))}
    </section>
  )
}

function focus(button: HTMLButtonElement | null) {
  button?.focus()
}
function reveal(section: HTMLElement | null) {
  section?.scrollIntoView({ block: "start" })
}

export function AgentChanges({
  ko,
  source,
  onClose,
}: {
  ko: boolean
  source: DraftSource
  onClose: (failure?: ErrorCode) => void
}) {
  const title = ko ? "수정안 작성" : "Draft changes"
  const [original] = useState(() =>
    source.editableBody ? source.body.replaceAll("\r\n", "\n") : "",
  )
  const [description, setDescription] = useState(source.description)
  const [body, setBody] = useState(original)
  const [diff, setDiff] = useState<AgentDefinitionDiff>()
  const [issue, setIssue] = useState<ErrorCode>()
  const [pending, setPending] = useState(false)
  const [discard, setDiscard] = useState(false)
  const request = useRef(0)
  useEffect(
    () => () => {
      request.current++
    },
    [],
  )
  const changed = description !== source.description || body !== original
  const invalidDescription =
    description !== source.description && !validAgentText(description, "description")
  const invalidBody = body !== original && !validAgentText(body, "body")
  const expired = issue !== undefined && issue !== "invalid" && issue !== "busy"
  const locked = pending || expired
  const canCompare = changed && !locked && !invalidBody && !invalidDescription
  function close() {
    if (pending) return
    if (discard) setDiscard(false)
    else if (changed) setDiscard(true)
    else onClose(expired ? issue : undefined)
  }
  function edit() {
    setDiff(undefined)
    setIssue(undefined)
  }
  async function compare() {
    if (!canCompare || discard) return
    const token = ++request.current
    edit()
    setPending(true)
    const result = await window.desktop.runtime
      .compareAgentDefinition({
        id: source.id,
        ...(body !== original ? { body } : {}),
        ...(description !== source.description ? { description } : {}),
      })
      .catch(() => null)
    if (token !== request.current) return
    setPending(false)
    if (result?.ok) setDiff(result.data)
    else if (result?.error.code !== "cancelled") setIssue(result?.error.code ?? "disconnected")
  }
  return (
    <Modal
      title={title}
      className="open:grid grid-rows-[auto_minmax(0,1fr)_auto] grid-cols-[minmax(0,1fr)]"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return
        // 연속 Esc에서 취소할 수 없는 네이티브 닫기가 발생하기 전에 처리한다.
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) close()
      }}
      onClose={(event) => {
        event.preventDefault()
        event.stopPropagation()
        close()
      }}
    >
      <header className="flex items-center justify-between border-b border-(--line) py-3 ps-5 pe-3">
        <h1>{title}</h1>
        <Close ko={ko} onClose={close} />
      </header>
      <div className="min-h-0 overflow-auto px-5 py-4 wrap-anywhere select-text" inert={discard}>
        <p className="mb-3">
          <span className="hint">
            {source.scope === "project" ? (ko ? "프로젝트" : "Project") : ko ? "사용자" : "User"} ·{" "}
          </span>
          <strong>
            <bdi>{source.name}</bdi>
          </strong>
        </p>
        {source.editableDescription && (
          <label className="block mb-3">
            {ko ? "설명" : "Description"}
            <textarea
              className="block mt-1 w-full resize-y"
              rows={2}
              spellCheck={false}
              autoComplete="off"
              value={description}
              readOnly={locked || discard}
              aria-invalid={invalidDescription}
              onChange={(e) => {
                edit()
                setDescription(e.currentTarget.value)
              }}
            />
          </label>
        )}
        {source.editableBody ? (
          <label className="block">
            {ko ? "본문" : "Text"}
            <textarea
              className="block mt-1 w-full resize-y"
              rows={5}
              spellCheck={false}
              autoComplete="off"
              value={body}
              readOnly={locked || discard}
              aria-invalid={invalidBody}
              onChange={(e) => {
                edit()
                setBody(e.currentTarget.value)
              }}
            />
          </label>
        ) : null}
        <p className="hint mt-1">
          {source.editableBody
            ? ko
              ? "원본의 줄 끝 형식과 마지막 줄바꿈을 유지합니다."
              : "Keeps the original line endings and final newline."
            : ko
              ? "줄 끝이 섞였거나 숨은 문자가 있어 본문은 읽기 전용입니다."
              : "Text is read-only due to mixed line endings or hidden characters."}
        </p>
        {diff && (
          <section aria-label={ko ? "변경 내용" : "Changes"} ref={reveal} className="scroll-mt-3">
            {diff.description && difference(ko, ko ? "설명" : "Description", diff.description)}
            {diff.body &&
              difference(
                ko,
                ko ? `본문 · ${diff.body.startLine}행` : `Text · Line ${diff.body.startLine}`,
                diff.body,
              )}
          </section>
        )}
      </div>
      <footer className="border-t border-(--line) px-5 py-3">
        {discard ? (
          <div className="actions justify-end">
            <span className="mr-auto" role="alert">
              {ko ? "수정안을 버릴까요?" : "Discard your changes?"}
            </span>
            <button
              type="button"
              ref={focus}
              className="secondary"
              onClick={() => setDiscard(false)}
            >
              {ko ? "계속 작성" : "Keep editing"}
            </button>
            <button type="button" onClick={() => onClose(expired ? issue : undefined)}>
              {ko ? "수정안 버리기" : "Discard changes"}
            </button>
          </div>
        ) : (
          <>
            {(invalidDescription || invalidBody || issue) && (
              <p role="alert" className="feedback mb-2">
                {invalidDescription
                  ? ko
                    ? "설명은 숨은 문자 없이 한 줄로 입력하세요."
                    : "Use one nonempty line without hidden characters."
                  : invalidBody
                    ? ko
                      ? "본문의 숨은 문자를 제거하세요."
                      : "Remove hidden characters from the text."
                    : expired
                      ? ko
                        ? "원본이나 연결이 바뀌었거나 확인할 수 없습니다. 필요한 내용을 복사한 뒤 다시 여세요."
                        : "The source changed or could not be verified. Copy what you need, then reopen it."
                      : issue === "busy"
                        ? ko
                          ? "다른 작업이 끝난 뒤 다시 시도하세요."
                          : "Try again when the current operation finishes."
                        : ko
                          ? "변경된 내용이 없거나 지원하지 않는 형식입니다. 크기와 내용을 확인하세요."
                          : "No changes or an unsupported format. Check the text and size."}
              </p>
            )}
            <div className="actions justify-between">
              <span className="hint" role="status">
                {pending ? (ko ? "비교 중…" : "Comparing…") : ko ? "저장되지 않음" : "Not saved"}
              </span>
              <button type="button" className="primary" onClick={compare} disabled={!canCompare}>
                {ko ? "변경 내용 비교" : "Compare changes"}
              </button>
            </div>
          </>
        )}
      </footer>
    </Modal>
  )
}
