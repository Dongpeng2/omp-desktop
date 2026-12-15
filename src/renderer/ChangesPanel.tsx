import { ArrowLeft, ChevronLeft, ChevronRight, GitBranch, RefreshCw } from "lucide-react"
import { Fragment, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { GitDiff, GitEntry, GitLink, GitListing, GitSide } from "../shared/changes"
import type { ErrorCode } from "../shared/ipc"
import { CheckpointPanel } from "./CheckpointPanel"
import "./changes.css"

type Props = { ko: boolean; link: GitLink }

export function ChangesPanel({ ko, link }: Props) {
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
        <CheckpointPanel ko={ko} link={link} />
      ) : git.error ? (
        <Problem ko={ko} code={git.error} />
      ) : !listing ? (
        <p role="status">{ko ? "Git 변경 조회 중…" : "Checking Git changes…"}</p>
      ) : "local" in listing ? (
        <p role="status">
          {ko ? "이 폴더는 Git 저장소가 아닙니다." : "This folder is not a Git repository."}
        </p>
      ) : (
        <Repository ko={ko} link={link} listing={listing} />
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

type Selection = { file: GitEntry; side: GitSide; diff?: GitDiff; error?: ErrorCode }

function Repository({
  ko,
  link,
  listing,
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
          {selected.diff ? (
            <Comparison ko={ko} diff={selected.diff} />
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

function Comparison({ ko, diff }: { ko: boolean; diff: GitDiff }) {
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
      <Pages ko={ko} count={pages.length}>
        {(page) =>
          pages[page]?.map(({ block, previous, side, start, end }, index, parts) => {
            const { before, after } = block
            const first = side === "before" || !before.count
            const last = side === "after" || !after.count
            const prior = after.at - 1
            const showEndings = lines.crlf && before.count > 0 && after.count > 0
            return (
              <Fragment key={`${block.id}:${side}`}>
                {parts[index - 1]?.block !== block && (
                  <div className="changes-hunk">
                    <code>{`@@ -${range(before)} +${range(after)} @@`}</code>
                  </div>
                )}
                {first &&
                  start === block[side].at &&
                  (!previous || previous.after.at + previous.after.count < prior) &&
                  context(prior)}
                {lines[side].slice(start, end).map((line, i) => {
                  const cr = line.endsWith("\r")
                  const number = start + i + 1
                  const hasEnding = number < lines[side].length || diff[side]?.text.endsWith("\n")
                  return (
                    <div key={number} className={`changes-line changes-${side}`}>
                      <span>{number}</span>
                      <span aria-hidden="true">{side === "before" ? "−" : "+"}</span>
                      <span className="sr-only">
                        {side === "before" ? (ko ? "삭제" : "Removed") : ko ? "추가" : "Added"}
                      </span>
                      <pre>{cr ? line.slice(0, -1) : line}</pre>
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
