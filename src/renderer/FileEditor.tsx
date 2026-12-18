import { ArrowUpRight, Copy } from "lucide-react"
import {
  Component,
  lazy,
  Suspense,
  type SyntheticEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react"
import type { CodeSelection, DocumentView, FileEntry, FileTarget } from "../shared/files"
import type { ErrorCode } from "../shared/ipc"
import { inspectSkillDocument } from "../shared/skill-document"
import { codeRange } from "./code-range"
import { displayPath } from "./file-name"
import { Close, Modal } from "./Palette"
import "./file-editor.css"

const Preview = lazy(() => import("./Timeline").then(({ Preview }) => ({ default: Preview })))

// A malformed document or failed preview chunk must never unmount the editor and its lease.
class FilePreview extends Component<{ ko: boolean; path: string; text: string }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    const { ko, path, text } = this.props
    if (this.state.failed)
      return (
        <p role="alert">
          {ko
            ? "미리 보기를 열지 못했습니다. 원문으로 돌아가세요."
            : "Preview unavailable. Return to source."}
        </p>
      )
    return (
      <div className="file-preview turns">
        <article className="assistant">
          <div>
            <Suspense
              fallback={<p role="status">{ko ? "미리 보기 여는 중…" : "Opening preview…"}</p>}
            >
              <Preview language={path.slice(path.lastIndexOf(".") + 1).toLowerCase()} text={text} />
            </Suspense>
          </div>
        </article>
      </div>
    )
  }
}

type Props = {
  ko: boolean
  target: FileTarget
  entry: FileEntry
  inspectionId?: string
  onClose: () => void
  onComment?: (code: CodeSelection) => void
}
type Command = "close" | "discard" | "save" | "editor"
type Step = "read" | "draft" | Command

function session({ target, entry, inspectionId, onClose }: Props, update: () => void) {
  let file: DocumentView | undefined
  let text = ""
  let encrypted = ""
  let composing = false
  let busy: Step | undefined
  let requested: Command | undefined
  let saving: string | undefined
  let saved = false
  let failure: { step: Step; code: ErrorCode } | undefined

  function accept(view: DocumentView) {
    file = view
    // textarea uses LF offsets. The main process retains BOM and original line endings.
    encrypted = view.edited.replace(/\r\n?/g, "\n")
  }

  async function execute(step: Step, body: string) {
    const api = window.desktop.files
    if (!file) {
      const reply = await api.read({ ...target, path: entry.path, inspectionId })
      if (!reply.ok) return reply.error.code
      accept(reply.data)
      text = encrypted
      return
    }
    const key = { ...target, handle: file.handle, revision: file.revision }
    if (step === "draft") {
      const reply = await api.draft({ ...key, text: body })
      if (!reply.ok) return reply.error.code
      file = { ...file, revision: reply.data, dirty: true }
      encrypted = body
    } else if (step === "save") {
      const reply = await api.save(key)
      if (!reply.ok) return reply.error.code
      accept(reply.data)
      saved = !reply.data.dirty && !reply.data.conflict && text === encrypted
    } else if (step !== "read") {
      const reply = await api[step](key)
      if (!reply.ok) return reply.error.code
    }
  }

  // Only one IPC owns the revision. Coalesce typing while an older draft is in flight.
  async function advance() {
    if (busy || composing) return
    const body = saving ?? text
    const step = !file ? "read" : encrypted !== body ? "draft" : requested
    if (!step) return
    busy = step
    update()
    const code = await execute(step, body).catch(() => "disconnected" as const)
    if (code && !file && (requested === "close" || code === "cancelled")) return onClose()
    if (!code && (step === "close" || step === "discard")) return onClose()
    busy = undefined
    if (code || step === requested) {
      requested = undefined
      saving = undefined
    }
    if (code) failure = { step, code }
    else if (failure?.step === "draft") failure = undefined
    update()
    if (!code || body !== text) void advance()
  }

  function request(command?: Command, latest?: string) {
    if (requested || composing) return
    if (command === "close" && !file && !busy) return onClose()
    if (file && latest !== undefined) text = latest
    if (command === "save") {
      if (!file || file.conflict || (!file.dirty && text === encrypted)) return
      // Freeze only the requested save. Input after it is encrypted against the new revision.
      saving = text
    }
    requested = command
    failure = undefined
    update()
    void advance()
  }

  function change(body: string, ime = composing) {
    if (body === text && ime === composing) return
    text = body
    saved = false
    composing = ime
    if (busy === "draft" && (requested === "close" || requested === "discard"))
      requested = undefined
    failure = undefined
    update()
    void advance()
  }

  return {
    request,
    change,
    view: () => ({
      file,
      text,
      composing,
      busy,
      requested,
      failure,
      saved,
      dirty: file?.dirty || encrypted !== text,
    }),
  }
}

function selectMatch(input: HTMLTextAreaElement, { line, column, text }: FileEntry) {
  input.focus()
  if (!line || !column || !text) return
  const value = input.value
  let start = 0
  for (let i = 1; i < line; i++) {
    start = value.indexOf("\n", start) + 1
    if (!start) return
  }
  const offset = start + column - 1
  if (!value.startsWith(text, offset) || value.lastIndexOf("\n", offset) >= start) return
  input.setSelectionRange(offset, offset + text.length)
  input.scrollTop =
    (line - 1) * Number.parseFloat(getComputedStyle(input).lineHeight) - input.clientHeight / 2
  if (column > 1 && input.scrollWidth > input.clientWidth) {
    // Measure just the prefix using the same tab stops and local fallback fonts as the editor.
    const prefix = document.createElement("span")
    prefix.className = "file-prefix"
    prefix.textContent = value.slice(start, offset)
    input.after(prefix)
    input.scrollLeft = prefix.offsetWidth - input.clientWidth / 3
    prefix.remove()
  }
}

function issue(ko: boolean, { step, code }: { step: Step; code: ErrorCode }) {
  if (step === "draft") {
    if (code === "unsupported" || code === "invalid")
      return ko
        ? "저장·복구 불가: UTF-8 1 MiB 제한과 제어 문자를 확인하세요."
        : "Cannot save or recover. Check for control characters or a UTF-8 size above 1 MiB."
    return ko
      ? "암호화하지 못해 최신 입력을 저장하거나 복구할 수 없습니다. 편집본을 복사하거나 다시 시도하세요."
      : "Encryption failed. The latest edits cannot be saved or recovered. Copy your edits or retry."
  }
  if (code === "cancelled") return ko ? "취소했습니다." : "Cancelled."
  if (step === "read") {
    if (code === "busy")
      return ko
        ? "다른 작업이 끝난 뒤 다시 시도하세요."
        : "Try again when the current operation has finished."
    if (code === "disconnected")
      return ko
        ? "편집본을 해독하지 못했습니다. 원래 PC와 Windows 사용자로 다시 열거나 설정 → 업데이트에서 확인하세요."
        : "This draft could not be decrypted. Try the original PC and Windows account, or review it in Settings → Updates."
    if (code === "unsupported")
      return ko
        ? "1 MiB 이하의 UTF-8 텍스트만 열 수 있습니다."
        : "Only UTF-8 text up to 1 MiB can be opened."
    if (code === "notFound")
      return ko
        ? "파일을 찾을 수 없습니다. 목록을 새로 읽으세요."
        : "File not found. Refresh the list."
    return ko
      ? "파일을 열지 못했습니다. 위치와 읽기 권한을 확인하세요."
      : "Cannot open this file. Check its location and permissions."
  }
  if (step === "editor")
    return ko
      ? "외부 편집기를 열지 못했습니다. 파일과 실행 프로그램을 확인하세요."
      : "Check the file and the external editor, then try again."
  if (step === "discard")
    return ko
      ? "변경 사항을 폐기하지 못했습니다. 다시 시도하세요."
      : "Could not discard changes. Try again."
  if (step === "close")
    return ko
      ? "편집기를 닫지 못했습니다. 다시 시도하세요."
      : "Could not close the editor. Try again."
  if (code === "conflict" || code === "stale")
    return ko
      ? "저장 중 파일이 바뀌었습니다. 편집본을 보존한 채 닫고 다시 열어 비교하세요."
      : "The file changed during save. Close and reopen to compare your retained edits."
  return ko
    ? "저장을 확인하지 못했습니다. 파일과 권한을 확인하고 다시 시도하세요."
    : "Save not confirmed. Check the file and permissions, then try again."
}

const skillMessages = {
  empty: ["Skill 문서가 비어 있습니다.", "The Skill document is empty."],
  separator: [
    "Skill 이름에 경로 구분자(/ 또는 \\)를 쓸 수 없습니다.",
    "Skill names cannot contain path separators (/ or \\).",
  ],
  unknown: [
    "이 형식은 Desktop에서 확인할 수 없습니다. 원문을 검토하세요.",
    "Desktop cannot check this format. Review the source.",
  ],
  checked: [
    "기본 형식에서 문제가 발견되지 않았습니다. OMP 실행 여부는 확인하지 않았습니다.",
    "No basic format issues found. Not tested in OMP.",
  ],
}

function firstDifference(original: string, text: string) {
  if (original === text) return
  let line = 1
  for (let i = 0; original[i] === text[i]; i++) {
    if (text[i] === "\n") line++
  }
  return line
}

export function FileEditor(props: Props) {
  const { ko, entry, onComment } = props
  const [, update] = useReducer((n: number) => n + 1, 0)
  const [editor] = useState(() => session(props, update))
  const { file, text, failure, requested, dirty, busy, composing, saved } = editor.view()
  const inspectAgain = props.inspectionId && failure?.step === "read"
  const input = useRef<HTMLTextAreaElement>(null)
  const [copy, setCopy] = useState<"done" | "manual">()
  const [mode, setMode] = useState<"source" | "preview" | "compare">("source")
  const preview = mode === "preview"
  const canCompare =
    file && !file.conflict && /^\.agents\/skills\/[^/]+\/SKILL\.md$/.test(file.relativePath)
  const comparing = canCompare && mode === "compare"
  const original = comparing ? file.original : undefined
  const baseline = useMemo(() => original?.replace(/\r\n?/g, "\n"), [original])
  const difference = useMemo(
    () => (baseline === undefined ? undefined : firstDifference(baseline, text)),
    [baseline, text],
  )
  const [skill, setSkill] = useState<ReturnType<typeof inspectSkillDocument>>()
  const [selected, setSelected] = useState(false)
  useLayoutEffect(() => {
    if (!file?.conflict) return
    setMode("source")
    if (document.activeElement === document.body) input.current?.focus()
  }, [file?.conflict])
  useLayoutEffect(() => {
    if (copy === "manual") {
      input.current?.focus()
      input.current?.select()
    }
  }, [copy])
  useEffect(() => {
    editor.request()
    function keydown(event: KeyboardEvent) {
      if (!(event.target instanceof Element && event.target.closest("dialog.file-editor"))) return
      if (event.isComposing || event.keyCode === 229 || editor.view().composing) return
      if (
        event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.code === "KeyS" || event.key.toLowerCase() === "s")
      ) {
        event.preventDefault()
        if (!event.repeat) editor.request("save", input.current?.value)
      } else if (event.key === "Escape") {
        event.preventDefault()
        if (!event.repeat) editor.request("close", input.current?.value)
      }
    }
    document.addEventListener("keydown", keydown)
    return () => document.removeEventListener("keydown", keydown)
  }, [editor])
  const handle = file?.handle
  useLayoutEffect(() => {
    if (handle && input.current) {
      selectMatch(input.current, entry)
      setSelected(input.current.selectionStart !== input.current.selectionEnd)
    }
  }, [handle, entry])

  function close(event?: SyntheticEvent) {
    event?.preventDefault()
    editor.request("close", input.current?.value)
  }

  async function copyEdits() {
    setCopy(undefined)
    try {
      await navigator.clipboard.writeText(text)
      if (editor.view().text === text) setCopy("done")
    } catch {
      setMode("source")
      setCopy("manual")
    }
  }

  const locked = Boolean(requested) || composing
  const progress =
    requested === "close"
      ? ko
        ? "닫는 중…"
        : "Closing…"
      : requested === "discard"
        ? ko
          ? "폐기 확인 중…"
          : "Confirming discard…"
        : requested === "editor"
          ? ko
            ? "외부 편집기 여는 중…"
            : "Opening editor…"
          : requested === "save"
            ? ko
              ? "저장 중…"
              : "Saving…"
            : composing
              ? ko
                ? "입력 중"
                : "Composing"
              : busy === "draft"
                ? ko
                  ? "암호화 중…"
                  : "Encrypting…"
                : dirty
                  ? failure?.step === "draft"
                    ? ""
                    : ko
                      ? "닫아도 암호화된 편집본 유지"
                      : "Encrypted edits kept on close"
                  : saved
                    ? ko
                      ? "저장했습니다."
                      : "Saved."
                    : ""
  return (
    <Modal className="file-editor" title={ko ? "파일 편집기" : "File editor"} onClose={close}>
      <header>
        <h1>
          <bdi>{displayPath(entry.path)}</bdi>
        </h1>
        {dirty && <span>{ko ? "미저장" : "Unsaved"}</span>}
        <Close ko={ko} onClose={close} />
      </header>
      {file && (
        <div className="file-toolbar actions">
          <button type="button" aria-pressed={mode === "source"} onClick={() => setMode("source")}>
            {ko ? "원문" : "Source"}
          </button>
          <button
            type="button"
            aria-pressed={preview}
            disabled={composing}
            onClick={() => setMode("preview")}
          >
            {ko ? "미리 보기" : "Preview"}
          </button>
          {canCompare && (
            <button
              type="button"
              aria-pressed={comparing}
              disabled={composing}
              onClick={() => setMode("compare")}
            >
              {ko ? "원본 비교" : "Compare original"}
            </button>
          )}
          {props.inspectionId && !preview && !file.conflict && (
            <button
              type="button"
              disabled={locked}
              onClick={() => setSkill(file.bom ? "unknown" : inspectSkillDocument(text))}
            >
              {ko ? "Skill 형식 확인" : "Check Skill format"}
            </button>
          )}
          {onComment && !preview && !file.conflict && (
            <button
              type="button"
              disabled={locked || !!busy || !!failure || !selected}
              onClick={() => {
                const field = input.current
                if (!field || field.value !== text || field.selectionStart === field.selectionEnd)
                  return
                onComment({
                  source: {
                    kind: "editor",
                    path: file.relativePath,
                    handle: file.handle,
                    revision: file.revision,
                  },
                  range: codeRange(text, field.selectionStart, field.selectionEnd),
                })
              }}
            >
              {ko ? "선택에 의견 달기" : "Comment on selection"}
            </button>
          )}
          <button
            type="button"
            disabled={locked}
            onClick={() => editor.request("editor", input.current?.value)}
          >
            <ArrowUpRight aria-hidden="true" />
            {ko ? "외부 편집기로 열기" : "Open in external editor"}
          </button>
        </div>
      )}
      {skill && !preview && !file?.conflict && (
        <p className="file-notice" role={skill === "checked" ? "status" : "alert"}>
          {skillMessages[skill][ko ? 0 : 1]}
        </p>
      )}
      {failure && (
        <div
          className="file-notice feedback"
          role={failure.code === "cancelled" ? "status" : "alert"}
        >
          <span>{issue(ko, failure)}</span>
          {inspectAgain ? (
            <span>
              {ko
                ? "닫고 설정의 Skills에서 다시 확인하세요."
                : "Close and inspect again in Settings → Skills."}
            </span>
          ) : (
            (failure.step === "read" || failure.step === "draft" || failure.step === "close") && (
              <button
                type="button"
                onClick={() =>
                  editor.request(
                    failure.step === "close" ? "close" : undefined,
                    input.current?.value,
                  )
                }
              >
                {ko ? "다시 시도" : "Retry"}
              </button>
            )
          )}
        </div>
      )}
      {!file && !failure && (
        <p className="file-notice" role="status">
          {progress || (ko ? "파일 읽는 중…" : "Reading file…")}
        </p>
      )}
      {file && (
        <>
          {file.conflict && (
            <div className="file-notice" role="alert">
              {ko
                ? "디스크 파일이 바뀌어 저장을 중단했습니다. 편집본을 복사하거나 보존한 채 닫으세요."
                : "File changed on disk. Save blocked. Copy your edits or close to keep them."}
            </div>
          )}
          <div className="file-panes">
            <div>
              {file.conflict && (
                <h2>
                  {ko ? "편집본" : "Your edits"} · {file.bom ? "UTF-8 BOM" : "UTF-8"}
                </h2>
              )}
              {comparing && (
                <h2>
                  {ko ? "편집본" : "Your edits"} ·{" "}
                  <span>
                    {difference
                      ? ko
                        ? `처음 다른 줄: ${difference}`
                        : `First difference: line ${difference}`
                      : ko
                        ? "본문 동일"
                        : "Same text"}
                  </span>
                </h2>
              )}
              {preview && <FilePreview ko={ko} path={entry.path} text={text} />}
              <textarea
                hidden={preview}
                ref={input}
                aria-label={ko ? "파일 내용" : "File contents"}
                spellCheck={false}
                autoComplete="off"
                readOnly={requested === "close" || requested === "discard"}
                wrap="off"
                value={text}
                onSelect={({ currentTarget: field }) =>
                  setSelected(field.selectionStart !== field.selectionEnd)
                }
                onChange={(event) => {
                  setCopy(undefined)
                  setSkill(undefined)
                  editor.change(event.currentTarget.value)
                }}
                onCompositionStart={(event) => {
                  setSkill(undefined)
                  editor.change(event.currentTarget.value, true)
                }}
                onCompositionEnd={(event) => editor.change(event.currentTarget.value, false)}
              />
            </div>
            {file.conflict && (
              <div>
                <h2>
                  {ko ? "디스크 파일" : "On disk"} · {file.currentBom ? "UTF-8 BOM" : "UTF-8"}
                </h2>
                <pre>{file.current}</pre>
              </div>
            )}
            {comparing && (
              <div>
                <h2>{ko ? "불러온 원본 · 읽기 전용" : "Loaded original · Read-only"}</h2>
                <textarea
                  className="file-original"
                  aria-label={ko ? "불러온 원본" : "Loaded original"}
                  readOnly
                  spellCheck={false}
                  wrap="off"
                  value={baseline}
                />
              </div>
            )}
          </div>
          <footer className="actions">
            <span role="status">{progress}</span>
            {dirty && (
              <>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={ko ? "편집본 복사" : "Copy edits"}
                  title={ko ? "편집본 복사" : "Copy edits"}
                  disabled={composing}
                  onClick={copyEdits}
                >
                  <Copy aria-hidden="true" />
                </button>
                <button
                  type="button"
                  disabled={locked}
                  onClick={() => editor.request("discard", input.current?.value)}
                >
                  {ko ? "변경 사항 폐기" : "Discard changes"}
                </button>
              </>
            )}
            <button
              type="button"
              className="primary"
              aria-label={ko ? "저장" : "Save"}
              aria-keyshortcuts="Control+S"
              disabled={locked || !dirty || file.conflict}
              onClick={() => editor.request("save", input.current?.value)}
            >
              {ko ? "저장" : "Save"}
              <kbd>Ctrl+S</kbd>
            </button>
          </footer>
          {copy && (
            <p className="file-notice" role="status">
              {copy === "done"
                ? ko
                  ? "편집본을 복사했습니다."
                  : "Edits copied."
                : ko
                  ? "Ctrl+C로 선택한 편집본을 복사하세요."
                  : "Press Ctrl+C to copy the selected edits."}
            </p>
          )}
        </>
      )}
    </Modal>
  )
}
