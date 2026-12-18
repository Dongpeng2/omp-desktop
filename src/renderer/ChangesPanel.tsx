import { ArrowLeft, ChevronLeft, ChevronRight, GitBranch, RefreshCw } from "lucide-react"
import { Fragment, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { GitDiff, GitEntry, GitLink, GitListing, GitPreview, GitSide } from "../shared/changes"
import type { CodeSelection } from "../shared/files"
import type { ErrorCode } from "../shared/ipc"
import { CheckpointPanel } from "./CheckpointPanel"
import { codeRange } from "./code-range"
import "./changes.css"

type Props = {
  ko: boolean
  link: GitLink
  turnEnd?: number
  onComment?: (selection: CodeSelection) => void
}

export function ChangesPanel({ ko, link, turnEnd, onComment }: Props) {
  const [git, setGit] = useState<{ listing?: GitListing; error?: ErrorCode }>()
  const refresh = ko ? "새로 고침" : "Refresh"
  async function load() {
    const pending = {}
    setGit(pending)
    try {
      const reply = await window.desktop.changes.list({ link })
      const result = reply.ok ? { listing: reply.data } : { error: reply.error.code }
      setGit((current) => (current === pending ? result : current))
    } catch {
      setGit((current) => (current === pending ? { error: "disconnected" } : current))
    }
  }
  const listing = git?.listing
  return (
    <div className="changes-panel">
      <div className="changes-views actions">
        <button type="button" aria-pressed={!git} onClick={() => setGit(undefined)}>
          {ko ? "체크포인트" : "Checkpoints"}
        </button>
        <button type="button" aria-pressed={!!git} onClick={() => !git && load()}>
          {ko ? "Git 변경" : "Git changes"}
        </button>
        {git && (
          <button
            type="button"
            className="icon-button"
            title={refresh}
            aria-label={refresh}
            disabled={!listing && !git.error}
            onClick={load}
          >
            <RefreshCw />
          </button>
        )}
      </div>
      {!git ? (
        <CheckpointPanel ko={ko} link={link} turnEnd={turnEnd} />
      ) : git.error ? (
        <Problem ko={ko} code={git.error} />
      ) : !listing ? (
        <p role="status">{ko ? "Git 변경 조회 중…" : "Checking Git changes…"}</p>
      ) : "local" in listing ? (
        <p role="status">
          {ko ? "이 폴더는 Git 저장소가 아닙니다." : "This folder is not a Git repository."}
        </p>
      ) : (
        <Repository ko={ko} link={link} listing={listing} onComment={onComment} />
      )}
    </div>
  )
}

function Problem({ ko, code, file }: { ko: boolean; code: ErrorCode; file?: boolean }) {
  const reasons: Partial<Record<ErrorCode, string>> = {
    denied: ko ? "작업 폴더 신뢰와 접근 권한을 확인하세요." : "Check workspace trust and access.",
    busy: ko ? "다른 작업이 끝난 뒤 다시 시도하세요." : "Wait for the current operation to finish.",
    timeout: ko ? "조회 시간이 초과되었습니다." : "The request timed out.",
    disconnected: ko ? "연결이 끊겼습니다." : "Connection lost.",
    unsupported: file
      ? ko
        ? "이 파일의 원문을 비교할 수 없습니다."
        : "Cannot verify both versions of this file."
      : ko
        ? "이 저장소의 형식, 설정 또는 크기를 지원하지 않습니다."
        : "This repository’s format, settings or size are not supported.",
    invalid: ko ? "선택한 변경 묶음을 확인할 수 없습니다." : "Invalid selection of changes.",
    stale: ko ? "비교 기준이 만료되었습니다." : "The comparison is out of date.",
    conflict: ko ? "저장소나 파일이 바뀌었습니다." : "The repository or file has changed.",
  }
  return (
    <p role="alert">
      {reasons[code] ?? (ko ? "Git 변경을 확인하지 못했습니다." : "Cannot read Git changes.")}{" "}
      {ko ? "목록을 새로 고치세요." : "Refresh the list to retry."}
    </p>
  )
}

const pageSize = 100

function Pages({
  ko,
  count,
  files,
  children,
}: {
  ko: boolean
  count: number
  files?: boolean
  children: (page: number) => ReactNode
}) {
  const [page, setPage] = useState(0)
  const previous = files ? (ko ? "이전 파일" : "Previous files") : ko ? "이전 줄" : "Previous lines"
  const next = files ? (ko ? "다음 파일" : "Next files") : ko ? "다음 줄" : "Next lines"
  return (
    <>
      {count > 1 && (
        <div className="changes-pages actions">
          <button
            type="button"
            className="icon-button"
            title={previous}
            aria-label={previous}
            disabled={!page}
            onClick={() => setPage(page - 1)}
          >
            <ChevronLeft />
          </button>
          <span role="status">
            {page + 1} / {count}
          </span>
          <button
            type="button"
            className="icon-button"
            title={next}
            aria-label={next}
            disabled={page + 1 === count}
            onClick={() => setPage(page + 1)}
          >
            <ChevronRight />
          </button>
        </div>
      )}
      {children(page)}
    </>
  )
}

type Selection = {
  file: GitEntry
  side: GitSide
  diff?: GitDiff
  error?: ErrorCode
  preparing?: boolean
  preview?: GitPreview
  limit?: "size" | "lines"
  unsupportedPreview?: boolean
}

function Repository({
  ko,
  link,
  listing,
  onComment,
}: Props & { listing: Exclude<GitListing, { local: true }> }) {
  const [selected, setSelected] = useState<Selection>()
  const trigger = useRef<HTMLButtonElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const open = !!selected
  useLayoutEffect(() => {
    if (open) back.current?.focus()
    else trigger.current?.focus()
  }, [open])

  async function compare(file: GitEntry, side: GitSide, button: HTMLButtonElement) {
    trigger.current = button
    const pending = { file, side }
    setSelected(pending)
    try {
      const reply = await window.desktop.changes.diff({
        link,
        revision: listing.revision,
        id: file.id,
        side,
      })
      const result = reply.ok ? { diff: reply.data } : { error: reply.error.code }
      setSelected((current) => (current === pending ? { ...pending, ...result } : current))
    } catch {
      setSelected((current) =>
        current === pending ? { ...pending, error: "disconnected" } : current,
      )
    }
  }

  async function preview(
    file: GitEntry,
    side: GitSide,
    diff: GitDiff,
    action: GitPreview["action"],
    selection: GitPreview["selection"],
  ) {
    const pending = { file, side, preparing: true }
    setSelected(pending)
    back.current?.focus()
    try {
      const reply = await window.desktop.changes.preview({
        link,
        revision: listing.revision,
        id: file.id,
        side,
        comparisonId: diff.comparisonId,
        action,
        selection,
      })
      const result = !reply.ok
        ? reply.error.code === "unsupported"
          ? { unsupportedPreview: true }
          : { error: reply.error.code }
        : "limit" in reply.data
          ? reply.data
          : { diff, preview: reply.data }
      setSelected((current) => (current === pending ? { file, side, ...result } : current))
    } catch {
      setSelected((current) =>
        current === pending ? { file, side, error: "disconnected" } : current,
      )
    }
  }

  const labels = {
    staged: ko ? "스테이징" : "Staged",
    unstaged: ko ? "미스테이징" : "Unstaged",
    untracked: ko ? "미추적" : "Untracked",
    blocked: ko ? "비교 불가" : "Cannot compare",
  }
  const bases = {
    staged: ko ? "커밋 → 인덱스" : "Commit → Index",
    unstaged: ko ? "인덱스 → 디스크" : "Index → Disk",
    untracked: ko ? "디스크" : "Disk",
    blocked: ko ? "변경 여부 미확인" : "Change status unknown",
  }
  const status = {
    added: ko ? "추가" : "Added",
    deleted: ko ? "삭제" : "Deleted",
    modified: ko ? "수정" : "Modified",
    mode: ko ? "모드 변경" : "Mode changed",
  }
  const groups = useMemo(
    () =>
      (["staged", "unstaged", "untracked", "blocked"] as const).map((side) => ({
        side,
        files: listing.files.filter((file) =>
          side === "blocked" ? file.blocked : !file.blocked && file[side],
        ),
      })),
    [listing],
  )
  if (selected?.error && ["stale", "conflict", "denied", "notFound"].includes(selected.error)) {
    return <Problem ko={ko} code={selected.error} />
  }
  return (
    <>
      <div className="changes-scroll" hidden={open}>
        <header className="actions">
          <GitBranch />
          <bdi>{listing.branch ?? (ko ? "브랜치 없음" : "No branch")}</bdi>
        </header>
        {!listing.files.length && (
          <p role="status">{ko ? "변경 사항이 없습니다." : "No changes."}</p>
        )}
        {groups.map(({ side, files }) => {
          return files.length ? (
            <details key={side} open>
              <summary>
                <strong>
                  {labels[side]} ({files.length})
                </strong>
                <span>{bases[side]}</span>
              </summary>
              {side === "blocked" && files.some((file) => file.blocked === "unsupported") && (
                <p className="changes-warning">
                  {ko
                    ? "바이너리, 대용량 파일, 특수 경로 또는 Git 변환 등으로 원문을 확인할 수 없는 파일은 비교하지 않습니다."
                    : "Cannot verify both versions for unsupported files, such as binary or large files, special paths or Git conversions."}
                </p>
              )}
              <Pages ko={ko} count={Math.ceil(files.length / pageSize)} files>
                {(page) =>
                  files.slice(page * pageSize, (page + 1) * pageSize).map((file) => {
                    if (side === "blocked")
                      return (
                        <div className="changes-file changes-warning" key={file.id}>
                          <bdi>{file.path}</bdi>
                          <span>
                            {file.blocked === "conflict"
                              ? ko
                                ? "충돌"
                                : "Conflict"
                              : ko
                                ? "미지원"
                                : "Unsupported"}
                          </span>
                        </div>
                      )
                    const change = file[side]
                    return (
                      <button
                        type="button"
                        className="changes-file"
                        key={file.id}
                        aria-label={`${labels[side]}: ${file.path}`}
                        aria-describedby={`${side}-${file.id}`}
                        onClick={(event) => compare(file, side, event.currentTarget)}
                      >
                        <bdi>{file.path}</bdi>
                        <span id={`${side}-${file.id}`}>
                          {change && status[change === true ? "added" : change]}
                        </span>
                        <ChevronRight />
                      </button>
                    )
                  })
                }
              </Pages>
            </details>
          ) : null
        })}
      </div>
      {selected && (
        <section
          className="changes-scroll"
          aria-label={labels[selected.side]}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.stopPropagation()
              setSelected(undefined)
            }
          }}
        >
          <header className="actions">
            <button type="button" ref={back} onClick={() => setSelected(undefined)}>
              <ArrowLeft />
              {ko ? "파일 목록" : "Back to files"}
            </button>
            <strong>{labels[selected.side]}</strong>
            <span>{bases[selected.side]}</span>
          </header>
          <h2>
            <bdi>{selected.file.path}</bdi>
          </h2>
          {selected.diff && selected.preview ? (
            <PreviewResult ko={ko} preview={selected.preview} diff={selected.diff} />
          ) : selected.diff ? (
            <Comparison
              ko={ko}
              diff={selected.diff}
              source={{
                kind: "git",
                path: selected.file.path,
                id: selected.file.id,
                revision: listing.revision,
                side: selected.side,
              }}
              onComment={onComment}
              onPreview={(source, action, blocks) =>
                preview(selected.file, selected.side, source, action, blocks)
              }
            />
          ) : selected.preparing ? (
            <p role="status">{ko ? "미리보기 확인 중…" : "Checking the preview…"}</p>
          ) : selected.limit || selected.unsupportedPreview ? (
            <p role="alert">
              {selected.limit
                ? ko
                  ? `결과가 ${selected.limit === "size" ? "1 MiB" : "50,000줄"} 한도를 넘습니다.`
                  : `The result exceeds ${selected.limit === "size" ? "1 MiB" : "50,000 lines"}.`
                : ko
                  ? "이 선택을 미리 볼 수 없습니다."
                  : "This selection cannot be previewed."}{" "}
              {ko
                ? "파일 목록에서 비교를 다시 열고 더 적은 변경 묶음이나 파일 전체를 선택하세요."
                : "Reopen the comparison from the file list and select fewer blocks or the whole file."}
            </p>
          ) : selected.error ? (
            <Problem ko={ko} code={selected.error} file />
          ) : (
            <p role="status">{ko ? "비교 중…" : "Comparing…"}</p>
          )}
        </section>
      )}
    </>
  )
}

function ending(version: GitDiff["before"], ko: boolean) {
  if (!version) return ko ? "파일 없음" : "Absent"
  if (!version.text) return ko ? "빈 파일" : "Empty file"
  if (!version.text.endsWith("\n")) return ko ? "마지막 줄바꿈 없음" : "No final newline"
  const newline = version.text.endsWith("\r\n") ? "CRLF" : "LF"
  return ko ? `마지막 줄바꿈 ${newline}` : `Final newline ${newline}`
}

const sides = ["before", "after"] as const
type Block = GitDiff["blocks"][number]

function range({ at, count }: Block["before"]) {
  return `${count ? at + 1 : at},${count}`
}

function paginate(blocks: Block[]) {
  const pages: {
    block: Block
    previous?: Block
    side: (typeof sides)[number]
    start: number
    end: number
  }[][] = []
  let offset = 0
  for (const [n, block] of blocks.entries()) {
    for (const side of sides) {
      const { at, count } = block[side]
      let start = at
      while (start < at + count) {
        const size = Math.min(at + count - start, pageSize - (offset % pageSize))
        const index = Math.floor(offset / pageSize)
        pages[index] ??= []
        pages[index].push({ block, previous: blocks[n - 1], side, start, end: start + size })
        start += size
        offset += size
      }
    }
  }
  return pages
}

function rows(version: GitDiff["before"]) {
  const result = version?.text.split("\n") ?? []
  if (result.at(-1) === "") result.pop()
  return result
}

function PreviewResult({ ko, preview, diff }: { ko: boolean; preview: GitPreview; diff: GitDiff }) {
  const title = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => title.current?.focus(), [])
  const { result, action, selection } = preview
  const unstage = action === "unstage"
  const revert = action === "revert"
  const selected = useMemo(() => {
    if (selection === "all") return null
    const ids = new Set(selection)
    return diff.blocks.filter((block) => ids.has(block.id))
  }, [diff, selection])
  const lines = useMemo(() => rows(result), [result])
  return (
    <>
      <h3 className="changes-result-title" ref={title} tabIndex={-1}>
        {revert
          ? ko
            ? "되돌린 후 작업 파일"
            : "Working file after Revert"
          : unstage
            ? ko
              ? "스테이징 해제 후 인덱스"
              : "Index after Unstage"
            : ko
              ? "스테이징 후 인덱스"
              : "Index after Stage"}
      </h3>
      <p>
        {ko
          ? "미리보기입니다. 변경 사항을 적용하지 않았습니다."
          : "Preview only. No changes applied."}
        {unstage &&
          selected &&
          (ko ? " 선택하지 않은 변경은 스테이징에 남습니다." : " Unselected changes stay staged.")}
        {revert &&
          (result
            ? ko
              ? " 인덱스 내용을 기준으로 되돌립니다."
              : " Revert uses the index, not the last commit."
            : ko
              ? " 미추적 파일은 Git에 원본이 없습니다."
              : " Git has no original for this untracked file.")}
        {revert &&
          selected &&
          (ko
            ? " 선택하지 않은 변경은 작업 파일에 남습니다."
            : " Unselected changes stay in the working file.")}
      </p>
      {selected ? (
        <details>
          <summary>{scopeLabel(ko, selected.length, diff.blocks.length)}</summary>
          <Pages ko={ko} count={Math.ceil(selected.length / pageSize)}>
            {(page) =>
              selected.slice(page * pageSize, (page + 1) * pageSize).map((block) => (
                <div className="changes-hunk" key={block.id}>
                  <code>{hunk(block)}</code>
                </div>
              ))
            }
          </Pages>
        </details>
      ) : null}
      <div className="changes-result-meta">
        {!selected && <span>{scopeLabel(ko, 0, diff.blocks.length)}</span>}
        <span>
          {result
            ? ending(result, ko)
            : revert
              ? ko
                ? "작업 파일 없음"
                : "No working file"
              : ko
                ? "인덱스에서 삭제"
                : "Removed from index"}
        </span>
        {result && <code>{result.mode}</code>}
      </div>
      <Pages ko={ko} count={Math.ceil(lines.length / pageSize)}>
        {(page) =>
          lines.slice(page * pageSize, (page + 1) * pageSize).map((text, index) => {
            const number = page * pageSize + index + 1
            return (
              <div className="changes-line" key={number}>
                <span>{number}</span>
                <span />
                <pre>{text.endsWith("\r") ? text.slice(0, -1) : text}</pre>
              </div>
            )
          })
        }
      </Pages>
    </>
  )
}

function hunk({ before, after }: Block) {
  return `@@ -${range(before)} +${range(after)} @@`
}

function scopeLabel(ko: boolean, count: number, total: number) {
  if (!count || count === total) return ko ? "파일 전체" : "Whole file"
  return ko ? `${total}개 중 ${count}개` : `${count} of ${total}`
}

function commentRange(button: HTMLButtonElement, version: GitDiff["before"], number: number) {
  const selection = document.getSelection()
  const row = button.parentElement?.querySelector("pre")
  if (!row || !version) return
  let from = number
  let to = number
  let left = 0
  let right = row.textContent.length
  if (selection && !selection.isCollapsed) {
    const span = selection.getRangeAt(0)
    const start = span.startContainer.parentElement
    const end = span.endContainer.parentElement
    const area = button.closest(".changes-scroll")
    if (
      !start ||
      !end ||
      !area?.contains(start) ||
      !area.contains(end) ||
      start.dataset.part !== row.dataset.part ||
      end.dataset.part !== row.dataset.part
    )
      return
    from = Number(start.dataset.line)
    to = Number(end.dataset.line)
    if (from > number || to < number) return
    left = span.startOffset
    right = span.endOffset
  }
  const text = version.text.replace(/\r\n?/g, "\n")
  let offset = 0
  for (let n = 1; n < from; n++) offset = text.indexOf("\n", offset) + 1
  const start = offset + left
  for (let n = from; n < to; n++) offset = text.indexOf("\n", offset) + 1
  const end = offset + right
  if (end > start) return codeRange(text, start, end)
}

function Comparison({
  ko,
  diff,
  source,
  onComment,
  onPreview,
}: {
  ko: boolean
  diff: GitDiff
  source: Pick<
    Extract<CodeSelection["source"], { kind: "git" }>,
    "kind" | "id" | "path" | "revision" | "side"
  >
  onComment?: Props["onComment"]
  onPreview: (
    diff: GitDiff,
    action: GitPreview["action"],
    selection: GitPreview["selection"],
  ) => void
}) {
  const [picked, setPicked] = useState(() => new Set<string>())
  const { side } = source
  const [revert, setRevert] = useState(false)
  const [invalidSelection, setInvalidSelection] = useState(false)
  const partial = diff.blocks.length > 1 && diff.before?.mode === diff.after?.mode
  const label = revert
    ? ko
      ? "되돌리기 미리보기"
      : "Preview Revert"
    : side === "staged"
      ? ko
        ? "스테이징 해제 미리보기"
        : "Preview Unstage"
      : ko
        ? "스테이징 미리보기"
        : "Preview Stage"
  const pages = useMemo(() => paginate(diff.blocks), [diff])
  const lines = useMemo(
    () => ({
      before: rows(diff.before),
      after: rows(diff.after),
      crlf: diff.before?.text.includes("\r") || diff.after?.text.includes("\r"),
    }),
    [diff],
  )
  function context(index: number) {
    const line = lines.after[index]
    if (line === undefined) return null
    return (
      <div className="changes-line">
        <span>{index + 1}</span>
        <span />
        <pre>{line.endsWith("\r") ? line.slice(0, -1) : line}</pre>
      </div>
    )
  }
  return (
    <>
      <div className="changes-preview actions">
        {(side === "untracked" || (side === "unstaged" && diff.before)) && (
          <select
            aria-label={ko ? "미리보기 대상" : "Preview target"}
            value={revert ? "revert" : "stage"}
            onChange={(event) => setRevert(event.target.value === "revert")}
          >
            <option value="stage">{ko ? "인덱스" : "Index"}</option>
            <option value="revert">{ko ? "작업 파일" : "Working file"}</option>
          </select>
        )}
        <button
          type="button"
          className={revert ? undefined : "index-preview"}
          onClick={() =>
            onPreview(
              diff,
              revert ? "revert" : side === "staged" ? "unstage" : "stage",
              picked.size && picked.size < diff.blocks.length
                ? diff.blocks.filter((b) => picked.has(b.id)).map((b) => b.id)
                : "all",
            )
          }
        >
          {label} · {scopeLabel(ko, picked.size, diff.blocks.length)}
        </button>
      </div>
      <div className="changes-versions">
        {sides.map((side) => {
          const version = diff[side]
          const label = side === "before" ? (ko ? "이전" : "Before") : ko ? "이후" : "After"
          return (
            <span key={side}>
              {label}: {ending(version, ko)}
              {version && diff.before?.mode !== diff.after?.mode && <code>{version.mode}</code>}
            </span>
          )
        })}
      </div>
      {!diff.blocks.length && diff.before && diff.after && (
        <p role="status">{ko ? "파일 모드만 변경되었습니다." : "Only the file mode changed."}</p>
      )}
      {onComment && (
        <p role={invalidSelection ? "alert" : undefined}>
          {invalidSelection
            ? ko
              ? "같은 변경 묶음의 한쪽에서만 선택하세요."
              : "Select code on one side of a single hunk."
            : ko
              ? "줄 번호로 해당 줄이나 선택한 코드에 의견을 남기세요."
              : "Use a line number to comment on that line or a selection."}
        </p>
      )}
      <Pages ko={ko} count={pages.length}>
        {(page) =>
          pages[page]?.map(({ block, previous, side, start, end }, index, parts) => {
            const { before, after } = block
            const first = side === "before" || !before.count
            const last = side === "after" || !after.count
            const prior = after.at - 1
            const visible = lines[side].slice(start, end)
            const focusLine = visible.findIndex((line) => line.length && line !== "\r")
            const showEndings = lines.crlf && before.count > 0 && after.count > 0
            return (
              <Fragment key={`${block.id}:${side}`}>
                {parts[index - 1]?.block !== block && (
                  <div className="changes-hunk">
                    {partial ? (
                      <label>
                        <input
                          type="checkbox"
                          checked={picked.has(block.id)}
                          onChange={(event) => {
                            const next = new Set(picked)
                            if (event.currentTarget.checked) next.add(block.id)
                            else next.delete(block.id)
                            setPicked(next)
                          }}
                        />
                        <span className="sr-only">{ko ? "변경 묶음 선택" : "Select hunk"}</span>
                        <code>{hunk(block)}</code>
                      </label>
                    ) : (
                      <code>{hunk(block)}</code>
                    )}
                  </div>
                )}
                {first &&
                  start === block[side].at &&
                  (!previous || previous.after.at + previous.after.count < prior) &&
                  context(prior)}
                {visible.map((line, i) => {
                  const cr = line.endsWith("\r")
                  const number = start + i + 1
                  const hasEnding = number < lines[side].length || diff[side]?.text.endsWith("\n")
                  return (
                    <div key={number} className={`changes-line changes-${side}`}>
                      {onComment && line && line !== "\r" ? (
                        <button
                          type="button"
                          className="changes-number"
                          tabIndex={i === focusLine ? 0 : -1}
                          title={
                            ko ? "이 줄 또는 선택에 의견 달기" : "Comment on this line or selection"
                          }
                          aria-label={
                            side === "after"
                              ? ko
                                ? `추가한 ${number}줄에 의견 달기`
                                : `Comment on added line ${number}`
                              : ko
                                ? `삭제한 ${number}줄에 의견 달기`
                                : `Comment on removed line ${number}`
                          }
                          onMouseDown={(event) => event.preventDefault()}
                          onKeyDown={(event) => {
                            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
                            const buttons = event.currentTarget
                              .closest(".changes-scroll")
                              ?.querySelectorAll<HTMLButtonElement>("button.changes-number")
                            if (!buttons) return
                            event.preventDefault()
                            const at = Array.from(buttons).indexOf(event.currentTarget)
                            buttons[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus()
                          }}
                          onClick={(event) => {
                            const range = commentRange(event.currentTarget, diff[side], number)
                            setInvalidSelection(!range)
                            if (range) {
                              event.currentTarget.focus()
                              onComment({
                                source: {
                                  ...source,
                                  comparisonId: diff.comparisonId,
                                  blockId: block.id,
                                  version: side,
                                  page,
                                },
                                range,
                              })
                            }
                          }}
                        >
                          {number}
                        </button>
                      ) : (
                        <span>{number}</span>
                      )}
                      <span aria-hidden="true">{side === "before" ? "−" : "+"}</span>
                      <span className="sr-only">
                        {side === "before" ? (ko ? "삭제" : "Removed") : ko ? "추가" : "Added"}
                      </span>
                      <pre data-part={`${block.id}:${side}`} data-line={number}>
                        {cr ? line.slice(0, -1) : line}
                      </pre>
                      {showEndings && hasEnding && <span>{cr ? "CRLF" : "LF"}</span>}
                    </div>
                  )
                })}
                {last &&
                  end === block[side].at + block[side].count &&
                  context(after.at + after.count)}
              </Fragment>
            )
          })
        }
      </Pages>
    </>
  )
}
