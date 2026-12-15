import { useEffect, useRef, useState } from "react"
import type { FileTarget } from "../shared/files"
import {
  type RuleApplication,
  type RuleChange,
  type RuleComparison,
  type RuleDocument,
  type RuleInspection,
  type RuleKey,
  ruleNames,
} from "../shared/rules"
import { failure, value } from "./useSessions"

const templates = {
  tdd: ["TDD", "TDD"],
  sdd: ["SDD", "SDD"],
  log: ["작업 기록", "Work log"],
  docs: ["문서 분류", "Documentation"],
  handoff: ["인수인계", "Handoff"],
} as const
const states = {
  present: ["기존 문서", "Existing"],
  missing: ["파일 없음", "Not found"],
  name: ["이름 충돌", "Name conflict"],
  unreadable: ["확인 불가", "Unavailable"],
} as const
const problems = {
  name: states.name,
  unreadable: states.unreadable,
  size: ["크기 제한 초과", "File too large"],
  encoding: ["인코딩 확인 필요", "Check encoding"],
  marker: ["기존 구역 확인 필요", "Check existing sections"],
  fence: ["닫히지 않은 코드 블록", "Unclosed code block"],
} as const

function release(reviewId: string, planId?: string) {
  void window.desktop.rules.close({ reviewId, planId }).catch(() => null)
}
function reveal(el: HTMLElement | null) {
  if (!el) return
  const row = el instanceof HTMLTextAreaElement ? el.parentElement : el
  row?.scrollIntoView({ block: "start" })
  if (document.activeElement === document.body) el.focus({ preventScroll: true })
}
function changesTitle(file: RuleComparison["files"][number], ko: boolean) {
  switch (file.kind) {
    case "append":
      return ko ? "기존 내용 뒤에 추가" : "Append to file"
    case "create":
      return ko ? "새 문서" : "New file"
    case "unchanged":
      return ko ? "변경 없음" : "No changes"
    case "blocked":
      return problems[file.reason][ko ? 0 : 1]
    case "review":
      return (
        (ko ? "적용 불가 · 연결 문서 검토 필요: " : "Cannot apply · Review linked files: ") +
        file.blocked.join(", ")
      )
  }
}

export function ProjectRules({
  ko,
  target,
  project,
  worktree,
}: {
  ko: boolean
  target?: FileTarget
  project?: string
  worktree: boolean
}) {
  const [review, setReview] = useState<RuleInspection>()
  const [open, setOpen] = useState<{ name: RuleDocument; text: string }>()
  const [preview, setPreview] = useState<RuleComparison>()
  const [keys, setKeys] = useState<RuleKey[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<{ name: RuleDocument; status: RuleApplication["status"] }>()
  const [creation, setCreation] = useState(false)
  const active = useRef<string | undefined>(undefined)
  const mounted = useRef(true)
  const lang = ko ? 0 : 1
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (active.current) release(active.current)
    }
  }, [])

  async function load(action: "inspect" | "compare" | RuleDocument) {
    if (!target || busy) return
    if (open?.name === action) {
      setOpen(undefined)
      return
    }
    setBusy(true)
    setError(undefined)
    setResult(undefined)
    setCreation(false)
    setOpen(undefined)
    setPreview(undefined)
    const api = window.desktop.rules
    try {
      if (action === "inspect") {
        setKeys([])
        setReview(undefined)
        const result = await value(api.inspect(target))
        if (!mounted.current) {
          release(result.reviewId)
          return
        }
        active.current = result.reviewId
        setReview(result)
      } else if (review) {
        const scope = { ...target, reviewId: review.reviewId }
        if (action === "compare") {
          const result = await value(api.compare({ ...scope, keys }))
          if (mounted.current) setPreview(result)
        } else {
          const result = await value(api.read({ ...scope, document: action }))
          if (mounted.current) setOpen({ name: action, text: result.text })
        }
      }
    } catch (reason) {
      if (!mounted.current) return
      const code = failure(reason)
      if (code === "unsupported" && action !== "inspect" && action !== "compare" && review) {
        setReview({
          ...review,
          documents: review.documents.map((doc) =>
            doc.name === action ? { ...doc, status: "unreadable" } : doc,
          ),
        })
        setError(action + (ko ? " · 인코딩을 확인하세요." : " · Check the encoding."))
        return
      }
      if (active.current) release(active.current)
      active.current = undefined
      setReview(undefined)
      setKeys([])
      setError(
        code === "unsupported"
          ? ko
            ? "문서 형식과 인코딩을 확인하세요."
            : "Check the file format and encoding."
          : code === "denied"
            ? ko
              ? "폴더 신뢰와 읽기 권한을 확인하세요."
              : "Check folder trust and read permissions."
            : ko
              ? "문서나 작업 위치를 확인할 수 없습니다. 다시 확인하세요."
              : "Files or workspace could not be verified. Inspect again.",
      )
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  async function apply({ name, kind }: Extract<RuleChange, { kind: "append" | "create" }>) {
    if (!target || !review || !preview || busy) return
    setBusy(true)
    setError(undefined)
    const { reviewId } = review
    const { planId } = preview
    const scope = { ...target, reviewId, planId }
    const api = window.desktop.rules
    setCreation(kind === "create")
    try {
      const response = await value(
        kind === "create"
          ? api.create({ ...scope, document: "AGENTS.md" })
          : api.apply({ ...scope, document: name }),
      )
      if (mounted.current) setResult({ name, status: response.status })
    } catch (reason) {
      if (!mounted.current) return
      const code = failure(reason)
      if (code === "cancelled") setResult({ name, status: "unchanged" })
      else if (kind === "create" && code === "conflict")
        setError(
          ko
            ? "AGENTS.md를 만들지 않았습니다. 같은 이름의 파일이나 진행 중인 작업이 있는지 다시 확인하세요."
            : "AGENTS.md was not created. Inspect again for a file with the same name or work in progress.",
        )
      else if (code === "busy" || code === "conflict")
        setError(
          ko
            ? "진행 중인 작업과 미저장 편집을 확인한 후 다시 확인하세요."
            : "Check running tasks and unsaved edits. Inspect again.",
        )
      else if (code === "stale" || code === "denied")
        setError(
          ko
            ? "문서나 작업 위치를 확인할 수 없습니다. 다시 확인하세요."
            : "Files or workspace could not be verified. Inspect again.",
        )
      else setResult({ name, status: "uncertain" })
    } finally {
      release(reviewId)
      active.current = undefined
      if (mounted.current) {
        setBusy(false)
        setReview(undefined)
        setOpen(undefined)
        setPreview(undefined)
        setKeys([])
      }
    }
  }

  const missing = review?.documents.some(
    (doc) => doc.name === "AGENTS.md" && doc.status === "missing",
  )
  const canCreate =
    missing && preview && !preview.readOnly && keys.every((key) => key === "tdd" || key === "sdd")

  return (
    <div className="min-w-0 wrap-anywhere break-keep">
      <div className="actions justify-between">
        <h2>
          {project ? (
            <>
              <bdi>{project}</bdi> · {worktree ? "Worktree" : "Local"}
            </>
          ) : ko ? (
            "현재 프로젝트"
          ) : (
            "Current project"
          )}
        </h2>
        <button
          type="button"
          className={review ? "secondary" : "primary"}
          disabled={busy || !target}
          onClick={() => load("inspect")}
        >
          {review || creation
            ? ko
              ? "다시 확인"
              : "Inspect again"
            : ko
              ? "문서 확인"
              : "Inspect files"}
        </button>
      </div>
      <p className="hint mt-1">
        {target
          ? ko
            ? "문서가 있어도 OMP가 적용했는지는 알 수 없습니다."
            : "Finding a file does not confirm OMP uses it."
          : ko
            ? "신뢰한 프로젝트를 열어 주세요."
            : "Open a trusted project first."}
      </p>
      {busy && (
        <p role="status" className="hint mt-2">
          {ko ? "문서 확인 중…" : "Checking files…"}
        </p>
      )}
      {error && (
        <p role="alert" className="feedback mt-2" tabIndex={-1} ref={reveal}>
          {error}
        </p>
      )}
      {result && (
        <p
          tabIndex={-1}
          ref={reveal}
          className={result.status === "uncertain" ? "feedback mt-2" : "mt-2"}
          role={result.status === "uncertain" ? "alert" : "status"}
        >
          <bdi>{result.name}</bdi>
          {" · "}
          {result.status === "applied"
            ? creation
              ? ko
                ? "문서를 만들었습니다."
                : "File created."
              : ko
                ? "구역을 추가했습니다."
                : "Sections added."
            : result.status === "unchanged"
              ? ko
                ? "미반영"
                : "Not applied"
              : ko
                ? "확인 필요 · 작업 위치의 미결 변경을 확인하세요."
                : "Check pending changes in this workspace."}
        </p>
      )}
      {review?.warning && (
        <p className="text-(--warning) mt-2" role="status">
          {ko
            ? "적용 여부 재확인 필요 · 다른 규칙이나 설정 위치가 있습니다."
            : "Check which rules apply. Another rules or settings location was found."}
        </p>
      )}
      {!review ? (
        <p className="hint mt-3 select-text">{ruleNames.join(" · ")}</p>
      ) : (
        <>
          {review.documents.some((doc) => doc.status === "present") && (
            <p className="hint mt-3">
              {ko
                ? "원문에 비공개 정보가 있을 수 있습니다."
                : "Files may contain private information."}
            </p>
          )}
          <ul className="mt-1 divide-y divide-(--line)">
            {review.documents.map(({ name, status }) => {
              const showing = open?.name === name
              const label = showing ? (ko ? "숨기기" : "Hide") : ko ? "현재 내용" : "View"
              return (
                <li key={name}>
                  <div className="setting-row">
                    <div className="min-w-0">
                      <span className="select-text">{name}</span>{" "}
                      <span className="hint ms-1">{states[status][lang]}</span>
                    </div>
                    {status === "present" && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        aria-expanded={showing}
                        aria-label={ko ? `${name} ${label}` : `${label} ${name}`}
                        onClick={() => load(name)}
                      >
                        {label}
                      </button>
                    )}
                  </div>
                  {showing && (
                    <textarea
                      aria-label={name + (ko ? " 현재 내용" : " contents")}
                      className="w-full mb-3 resize-y font-mono"
                      rows={6}
                      spellCheck={false}
                      ref={reveal}
                      readOnly
                      value={open.text}
                    />
                  )}
                </li>
              )
            })}
          </ul>
          <fieldset className="mt-4" disabled={busy}>
            <legend className="font-semibold">{ko ? "초기화 템플릿" : "Setup templates"}</legend>
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
              {(Object.keys(templates) as RuleKey[]).map((key) => (
                <label key={key} className="inline-flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={keys.includes(key)}
                    onChange={(e) => {
                      if (preview) release(review.reviewId, preview.planId)
                      setPreview(undefined)
                      setKeys(
                        e.currentTarget.checked
                          ? [...keys, key]
                          : keys.filter((item) => item !== key),
                      )
                    }}
                  />
                  {templates[key][lang]}
                </label>
              ))}
            </div>
            <div className="actions justify-between mt-3">
              <span className="hint">
                {missing
                  ? ko
                    ? "AGENTS.md를 만들려면 TDD나 SDD 또는 둘만 선택하세요."
                    : "To create AGENTS.md, select only TDD, SDD or both."
                  : ko
                    ? "한 번에 한 문서에 구역을 추가할 수 있습니다."
                    : "Append to one existing file at a time."}
              </span>
              <button
                type="button"
                className="primary"
                disabled={!keys.length}
                onClick={() => load("compare")}
              >
                {ko ? "변경 내용 비교" : "Compare changes"}
              </button>
            </div>
          </fieldset>
          {preview && (
            <section
              className="mt-4"
              aria-label={ko ? "변경 내용" : "Changes"}
              ref={reveal}
              tabIndex={-1}
            >
              {preview.readOnly && (
                <p role="status" className="pb-2 text-(--warning)">
                  {preview.readOnly === "conflict"
                    ? ko
                      ? "Git 작업 중이라 읽기만 가능합니다. 작업이 끝나면 다시 비교하세요."
                      : "Git is busy. Read only until you compare again after it finishes."
                    : ko
                      ? "이 Git 구성에서는 제안만 확인할 수 있습니다."
                      : "You can preview changes, but this Git setup does not support applying them."}
                </p>
              )}
              {preview.files.map((file) => (
                <div key={file.name} className="border-t border-(--line) py-3">
                  <div className="actions justify-between">
                    <div className="min-w-0">
                      <h3 className="font-semibold">{file.name}</h3>
                      <p
                        className={
                          file.kind === "review" || file.kind === "blocked"
                            ? "text-(--warning)"
                            : "hint"
                        }
                      >
                        {changesTitle(file, ko)}
                      </p>
                    </div>
                    {file.kind === "append" && !preview.readOnly && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => apply(file)}
                        aria-label={ko ? `${file.name}에 추가…` : `Append to ${file.name}…`}
                      >
                        {ko ? "추가…" : "Append…"}
                      </button>
                    )}
                    {file.kind === "create" && file.name === "AGENTS.md" && canCreate && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => apply(file)}
                        aria-label={ko ? "AGENTS.md 만들기…" : "Create AGENTS.md…"}
                      >
                        {ko ? "만들기…" : "Create…"}
                      </button>
                    )}
                  </div>
                  {"suggestion" in file && file.suggestion && (
                    <pre
                      className="mt-2 whitespace-pre-wrap wrap-anywhere select-text bg-(--input) p-2"
                      lang="ko"
                    >
                      {file.suggestion}
                    </pre>
                  )}
                </div>
              ))}
            </section>
          )}
        </>
      )}
    </div>
  )
}
