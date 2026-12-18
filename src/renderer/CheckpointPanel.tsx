import { ChevronRight, RefreshCw } from "lucide-react"
import { useEffect, useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import type {
  Changes,
  RecoveryList,
  RecoverySession,
  Restored,
  WorkspaceReview,
} from "../shared/recovery"
import "./checkpoint.css"

type Source = RecoveryList["items"][number]
type Change = Changes["changes"][number]
type Interrupted = RecoveryList["interruptions"][number]
type Props = {
  ko: boolean
  link: RecoverySession | Pick<RecoverySession, "projectId" | "workspaceId">
  turnEnd?: number
}

export function CheckpointPanel({ ko, link, turnEnd }: Props) {
  const { projectId, workspaceId } = link
  const key = "sessionId" in link ? `${link.sessionId}:${link.generation}` : "workspace"
  return (
    <Recovery key={`${projectId}:${workspaceId}:${key}`} ko={ko} link={link} turnEnd={turnEnd} />
  )
}

const reasons = {
  git: ["Git 관리 영역", "Git metadata"],
  repository: ["중첩 저장소 또는 서브모듈", "Nested repository or submodule"],
  link: ["링크", "Link"],
  volume: ["다른 볼륨", "Different volume"],
  reserved: ["예약 경로", "Reserved path"],
  special: ["특수 파일", "Special file"],
} as const

function Versions({
  ko,
  file,
  outdated,
}: {
  ko: boolean
  outdated?: boolean
  file: Change | Exclude<Interrupted, { state: "unavailable" }>
}) {
  const [expanded, setExpanded] = useState(false)
  const interrupted = "expected" in file
  const versions = [
    [ko ? "이전" : "Before", file.before, !interrupted && file.beforeText],
    [
      interrupted ? (ko ? "예정" : "Expected") : ko ? "이후" : "After",
      interrupted ? file.expected : file.after,
      !interrupted && file.afterText,
    ],
    [
      outdated ? (ko ? "비교 시점" : "At comparison") : ko ? "현재" : "Current",
      file.current,
      !interrupted && file.currentText,
    ],
  ] as const
  return (
    <details
      className="checkpoint-versions"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary title={ko ? "내용 및 해시 보기" : "View contents and hashes"}>
        <ChevronRight />
        {versions.map(([label, revision]) => (
          <span key={label}>
            <span>{label}</span>
            <span>
              {!revision
                ? ko
                  ? "파일 없음"
                  : "Absent"
                : !revision.size
                  ? ko
                    ? "빈 파일"
                    : "Empty file"
                  : `${revision.size.toLocaleString(ko ? "ko-KR" : "en-US")} B`}
            </span>
            {revision && <code>{revision.sha256.slice(0, 8)}</code>}
          </span>
        ))}
      </summary>
      {expanded &&
        versions.map(
          ([label, revision, text]) =>
            revision && (
              <div key={label}>
                {label} · SHA-256 <code>{revision.sha256}</code>
                {text && <pre>{text}</pre>}
                {!interrupted && text === undefined && revision.size > 0 && (
                  <p>{ko ? "텍스트 미리보기 없음" : "Text preview unavailable"}</p>
                )}
              </div>
            ),
        )}
    </details>
  )
}

function Paths({ title, paths }: { title: string; paths: string[] }) {
  if (!paths.length) return null
  return (
    <div>
      {title}
      <ul>
        {paths.map((path) => (
          <li key={path}>
            <bdi>{path}</bdi>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Comparison({
  ko,
  view,
  disabled,
  outdated,
  review,
}: {
  ko: boolean
  view: Changes
  disabled: boolean
  outdated: boolean
  review: (ids: string[]) => void
}) {
  const [showExcluded, setShowExcluded] = useState(false)
  const [selected, setSelected] = useState(() => new Set<string>())

  function choice(file: Change, id: string, label: string) {
    return (
      <label>
        <input
          type="checkbox"
          aria-label={`${label}: ${file.path}`}
          disabled={disabled}
          checked={selected.has(id)}
          onChange={(event) => {
            const next = new Set(selected)
            if (!event.currentTarget.checked) next.delete(id)
            else {
              if (id === file.id) {
                for (const block of file.blocks) if (block.id) next.delete(block.id)
              } else if (file.id) next.delete(file.id)
              next.add(id)
            }
            setSelected(next)
          }}
        />
        {label}
      </label>
    )
  }

  return (
    <>
      <div className="checkpoint-scroll">
        <p className={view.indexChanged ? "checkpoint-warning" : undefined}>
          {view.indexChanged
            ? ko
              ? "Git 인덱스 변경이 있습니다. 작업 파일만 복원하고 현재 인덱스를 유지합니다."
              : "Git index changes detected. Only working files will be restored; the current index is preserved."
            : ko
              ? "선택한 변경만 되돌립니다. Git 인덱스는 유지합니다."
              : "Only selected changes will be reversed. The Git index is preserved."}
        </p>
        {view.excluded.length > 0 && (
          <details
            className="checkpoint-excluded"
            onToggle={(event) => setShowExcluded(event.currentTarget.open)}
          >
            <summary>
              {ko
                ? `보호 제외 경로 ${view.excluded.length}개`
                : `Excluded paths (${view.excluded.length})`}
            </summary>
            {showExcluded &&
              view.excluded.map(({ path, reason }) => (
                <div key={path}>
                  <bdi>{path}</bdi> <span>{reasons[reason][ko ? 0 : 1]}</span>
                </div>
              ))}
          </details>
        )}
        {view.conflicts.length > 0 && (
          <div className="checkpoint-warning">
            <Paths
              title={
                ko
                  ? "충돌 · 선택 가능한 변경만 복원할 수 있습니다."
                  : "Conflict · Only selectable changes can be restored."
              }
              paths={view.conflicts}
            />
          </div>
        )}
        {!view.changes.length && !view.conflicts.length && (
          <p>{ko ? "이 작업에서 변경한 파일이 없습니다." : "No file changes in this operation."}</p>
        )}
        {view.changes.map((file) => (
          <article key={file.path}>
            <header className="actions">
              <bdi>{file.path}</bdi>
              <span>
                {!file.before && !file.after
                  ? ko
                    ? "생성 후 삭제"
                    : "Created then deleted"
                  : !file.before
                    ? ko
                      ? "생성"
                      : "Created"
                    : !file.after
                      ? ko
                        ? "삭제"
                        : "Deleted"
                      : ko
                        ? "수정"
                        : "Modified"}
              </span>
              {file.binary && <span>{ko ? "바이너리" : "Binary"}</span>}
              {file.id ? (
                choice(file, file.id, ko ? "파일 전체" : "Whole file")
              ) : (
                <span className="checkpoint-warning">
                  {ko ? "전체 복원 불가" : "Whole file unavailable"}
                </span>
              )}
            </header>
            {file.editorBlocked && (
              <p className="checkpoint-warning">
                {ko
                  ? "열려 있거나 미저장 편집이 있습니다. 파일 탭에서 확인한 뒤 다시 비교하세요."
                  : "Open file or unsaved edits. Check the Files tab, then compare again."}
              </p>
            )}
            <Versions ko={ko} file={file} outdated={outdated} />
            {file.blocks.map((block, index) => (
              <div key={block.id ?? `${block.beforeLine}:${block.afterLine}:${index + 1}`}>
                <div className="checkpoint-hunk">
                  <code>
                    @@ -{block.beforeLine} +{block.afterLine} @@
                  </code>
                  {block.id ? (
                    choice(file, block.id, ko ? `블록 ${index + 1}` : `Block ${index + 1}`)
                  ) : (
                    <span>{ko ? "비교만 가능" : "Comparison only"}</span>
                  )}
                </div>
                {block.before && (
                  <div className="checkpoint-remove">
                    <span>−</span>
                    <pre>{block.before}</pre>
                  </div>
                )}
                {block.after && (
                  <div className="checkpoint-add">
                    <span>+</span>
                    <pre>{block.after}</pre>
                  </div>
                )}
              </div>
            ))}
          </article>
        ))}
      </div>
      {view.changes.length > 0 && (
        <footer className="actions">
          <span>{ko ? `${selected.size}개 선택` : `${selected.size} selected`}</span>
          <button
            className="secondary"
            type="button"
            disabled={disabled || !selected.size}
            onClick={() => review([...selected])}
          >
            {view.undo
              ? ko
                ? "복원 취소 검토"
                : "Review undo"
              : ko
                ? "복원 검토"
                : "Review restore"}
          </button>
        </footer>
      )}
    </>
  )
}

function Interruptions({
  ko,
  items,
  disabled,
  review,
}: {
  ko: boolean
  items: Interrupted[]
  disabled: boolean
  review: (item: Interrupted) => void
}) {
  if (!items.length) return null
  const states = {
    before: ko ? "미적용" : "Not applied",
    after: ko ? "적용됨" : "Applied",
    detached: ko ? "원본 분리 중" : "Original detached",
    conflict: ko ? "충돌" : "Conflict",
  }
  return (
    <>
      <p className="checkpoint-warning">
        {ko ? "중단된 작업을 먼저 확인하세요." : "Review interrupted operations first."}
      </p>
      {items.map((item) => {
        if (item.state === "unavailable")
          return (
            <article key={item.id}>
              <header className="actions">
                <bdi>{item.path}</bdi>
              </header>
              <p className="checkpoint-warning">
                {ko
                  ? "파일을 확인할 수 없습니다. 원래 경로와 접근 권한을 확인한 뒤 새로 고치세요."
                  : "Cannot check this file. Check the original path and access, then refresh."}
              </p>
            </article>
          )
        const detached = item.state === "detached"
        const action = detached
          ? ko
            ? "분리한 원본 되돌리기"
            : "Put back original"
          : ko
            ? "현재 상태 검토"
            : "Review current state"
        return (
          <article key={item.id}>
            <header className="actions">
              <bdi>{item.path}</bdi>
              <span className="checkpoint-warning">{states[item.state]}</span>
            </header>
            <Versions ko={ko} file={item} />
            {item.unknownResidue && (
              <p className="checkpoint-warning">
                {ko
                  ? "소유자를 확인할 수 없는 파일은 삭제하지 않습니다."
                  : "Files with unknown ownership will not be deleted."}
              </p>
            )}
            {item.state !== "conflict" && !(detached && item.unknownResidue) ? (
              <>
                <p>
                  {detached
                    ? ko
                      ? "기존 경로가 비어 있을 때만 복귀합니다."
                      : "Only if the original path is still empty."
                    : ko
                      ? "현재 상태를 유지하고 확인된 임시 파일만 정리합니다."
                      : "Keep the current state and remove only verified temporary files."}
                </p>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={`${action}: ${item.path}`}
                  onClick={() => review(item)}
                >
                  {action}
                </button>
              </>
            ) : (
              <p>
                {ko
                  ? "상태를 확정할 수 없어 처리가 차단되었습니다. 파일을 확인하고 목록을 새로 고치세요."
                  : "Unresolved state. Processing is blocked. Check the file and refresh the list."}
              </p>
            )}
          </article>
        )
      })}
    </>
  )
}

function problem(code: ErrorCode, ko: boolean) {
  switch (code) {
    case "cancelled":
      return ko ? "취소했습니다." : "Cancelled."
    case "stale":
    case "conflict":
      return ko
        ? "비교 기준이 달라졌거나 충돌이 있습니다."
        : "The comparison is out of date or there is a conflict."
    case "denied":
      return ko ? "작업 폴더 접근 권한을 확인하세요." : "Check workspace permissions."
    case "busy":
      return ko
        ? "진행 중인 작업이 끝날 때까지 기다리세요."
        : "Wait for the current operation to finish."
    case "disconnected":
      return ko
        ? "연결이 끊겨 결과를 확인하지 못했습니다."
        : "Connection lost. The result is unknown."
    case "timeout":
      return ko ? "확인 시간이 지났습니다." : "The request timed out."
    default:
      return ko
        ? "복구 자료와 작업 폴더를 확인하지 못했습니다."
        : "Could not verify recovery data and workspace files."
  }
}

function focusOnEntry(button: HTMLButtonElement | null) {
  if (document.activeElement === document.body) button?.focus()
}

function Recovery({ ko, link, turnEnd }: Props) {
  const [query, setQuery] = useState<{ source?: Source; returnTo?: string; automatic?: boolean }>(
    {},
  )
  const [seen, setSeen] = useState(turnEnd)
  const [view, setView] = useState<RecoveryList | Changes | WorkspaceReview>()
  const [workspace, setWorkspace] = useState(!("sessionId" in link))
  const [error, setError] = useState<ErrorCode>()
  const [action, setAction] = useState<"refresh" | "apply">()
  const pending = action !== undefined
  const [outcome, setOutcome] = useState<Restored | "returned" | "kept">()
  const { projectId, workspaceId } = link
  const selected = "sessionId" in link && !workspace ? link : undefined
  const sessionId = selected?.sessionId
  const generation = selected?.generation
  if (seen !== turnEnd) {
    setSeen(turnEnd)
    // 목록을 요청하면 main의 비교·중단 확인 근거가 무효화된다.
    if (
      turnEnd !== undefined &&
      selected &&
      !query.source &&
      !pending &&
      !error &&
      view &&
      "items" in view &&
      !view.interruptions.length &&
      !view.workspaceBlocked
    ) {
      setAction("refresh")
      setQuery({ automatic: true })
    }
  }
  useEffect(() => {
    let current = true
    const api = window.desktop.checkpoint
    const session =
      sessionId && generation ? { projectId, workspaceId, sessionId, generation } : undefined
    const request = !session
      ? api.pending({ projectId, workspaceId })
      : query.source
        ? api.preview({ ...session, sourceId: query.source.id })
        : api.list(session)
    request.then(
      (reply) => {
        if (!current) return
        if (query.automatic) setAction(undefined)
        if (reply.ok) setView(reply.data)
        else if (!query.automatic) setError(reply.error.code)
      },
      () => {
        if (!current) return
        if (query.automatic) setAction(undefined)
        else setError("disconnected")
      },
    )
    return () => {
      current = false
    }
  }, [query, projectId, workspaceId, sessionId, generation])

  function load(next: typeof query) {
    setOutcome(undefined)
    setView(undefined)
    setError(undefined)
    setQuery(next)
  }

  function cancel() {
    if (query.source && !pending) load({ returnTo: query.source.id })
  }

  async function submit(request: { previewId: string; changeIds: string[] } | Interrupted) {
    setOutcome(undefined)
    setAction("apply")
    try {
      const api = window.desktop.checkpoint
      const result = selected
        ? "previewId" in request
          ? await api.restore({ ...selected, ...request })
          : await api.acknowledge({ ...selected, id: request.id })
        : view && "generation" in view && "id" in request
          ? await api.resolve({
              projectId,
              workspaceId,
              generation: view.generation,
              id: request.id,
            })
          : undefined
      if (!result) {
        setError("stale")
        return
      }
      if (!result.ok) {
        if (result.error.code === "denied") setView(undefined)
        setError(result.error.code)
      } else {
        load({})
        setOutcome(
          result.data ?? ("state" in request && request.state === "detached" ? "returned" : "kept"),
        )
      }
    } catch {
      setError("disconnected")
    } finally {
      setAction(undefined)
    }
  }

  const busy = pending || (!view && !error)
  const refresh = query.source ? (ko ? "다시 비교" : "Compare again") : ko ? "새로 고침" : "Refresh"
  const time = new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
    dateStyle: "medium",
    timeStyle: "medium",
  })
  const title = {
    undo: ko ? "복원 취소" : "Undo restore",
    checkpoint: ko ? "체크포인트" : "Checkpoint",
  }
  return (
    <section
      className="checkpoint"
      aria-label={ko ? "체크포인트" : "Checkpoints"}
      onKeyDown={(event) => {
        if (query.source && event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation()
          cancel()
        }
      }}
    >
      <header className="actions">
        {query.source ? (
          <>
            <button type="button" ref={focusOnEntry} disabled={pending} onClick={cancel}>
              {ko ? "취소" : "Cancel"}
            </button>
            <div>
              <h2>{title[query.source.kind]}</h2>
              <time>{time.format(query.source.createdAt)}</time>
            </div>
          </>
        ) : "sessionId" in link ? (
          <select
            aria-label={ko ? "기록 범위" : "History scope"}
            disabled={pending}
            value={workspace ? "workspace" : "session"}
            onChange={(event) => {
              setWorkspace(event.currentTarget.value === "workspace")
              load({})
            }}
          >
            <option value="session">{ko ? "세션 체크포인트" : "Session checkpoints"}</option>
            <option value="workspace">{ko ? "작업 위치 복구" : "Workspace recovery"}</option>
          </select>
        ) : (
          <h2>{ko ? "작업 위치 복구" : "Workspace recovery"}</h2>
        )}
        <button
          type="button"
          className={query.source ? undefined : "icon-button"}
          disabled={busy}
          onClick={() => load({ source: query.source, returnTo: query.returnTo })}
          title={refresh}
          aria-label={refresh}
        >
          <RefreshCw />
          {query.source && refresh}
        </button>
      </header>
      {busy && (
        <p role="status">
          {action === "apply"
            ? ko
              ? "확인 및 처리 중…"
              : "Awaiting confirmation or applying…"
            : ko
              ? "불러오는 중…"
              : "Loading…"}
        </p>
      )}
      {outcome === "kept" && (
        <p role="status">{ko ? "현재 상태를 유지했습니다." : "Current state kept."}</p>
      )}
      {outcome === "returned" && (
        <p role="status">{ko ? "분리한 원본을 되돌렸습니다." : "Original put back."}</p>
      )}
      {typeof outcome === "object" && (
        <div role="status">
          <Paths title={ko ? "적용" : "Applied"} paths={outcome.applied} />
          <Paths title={ko ? "건너뜀" : "Skipped"} paths={outcome.skipped} />
          <Paths title={ko ? "충돌" : "Conflicts"} paths={outcome.conflicts} />
        </div>
      )}
      {error && (
        <p role={error === "cancelled" ? "status" : "alert"}>
          {problem(error, ko)}{" "}
          {query.source
            ? ko
              ? "다시 비교하거나 목록에서 중단된 작업을 확인하세요."
              : "Compare again or check the list for interrupted operations."
            : ko
              ? "목록을 새로 고쳐 다시 비교하세요."
              : "Refresh the list to compare again."}
        </p>
      )}
      {view && "interruptions" in view && (
        <div className="checkpoint-scroll">
          {"items" in view && view.workspaceBlocked && (
            <p className="checkpoint-warning">
              {ko
                ? "다른 작업이 중단됐습니다. 작업 위치 복구에서 먼저 확인하세요."
                : "Another operation was interrupted. Open Workspace recovery to review it first."}
            </p>
          )}
          <Interruptions
            ko={ko}
            items={view.interruptions}
            disabled={busy || !!error}
            review={submit}
          />
          {!view.interruptions.length &&
            ("items" in view ? (
              !view.items.length && (
                <p>{ko ? "이 세션에 체크포인트가 없습니다." : "No checkpoints in this session."}</p>
              )
            ) : (
              <p>{ko ? "확인할 작업이 없습니다." : "No interrupted operations."}</p>
            ))}
          {"items" in view &&
            view.items.map((item) => (
              <button
                type="button"
                className="checkpoint-source"
                ref={query.returnTo === item.id ? focusOnEntry : undefined}
                disabled={pending || view.workspaceBlocked || view.interruptions.length > 0}
                key={item.id}
                onClick={() => load({ source: item })}
              >
                <span>{title[item.kind]}</span>
                <time>{time.format(item.createdAt)}</time>
                <span>
                  {ko
                    ? `파일 ${item.files}개`
                    : `${item.files} ${item.files === 1 ? "file" : "files"}`}
                </span>
                {item.interrupted && (
                  <span className="checkpoint-warning">{ko ? "중단" : "Interrupted"}</span>
                )}
                <ChevronRight />
              </button>
            ))}
        </div>
      )}
      {view && "changes" in view && (
        <Comparison
          view={view}
          ko={ko}
          disabled={pending || !!error}
          outdated={error === "conflict" || error === "stale"}
          review={(changeIds) => submit({ previewId: view.previewId, changeIds })}
        />
      )}
    </section>
  )
}
