import {
  ChevronRight,
  FileClock,
  FileText,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  Square,
} from "lucide-react"
import { type KeyboardEvent, useEffect, useRef, useState } from "react"
import type { FileEntry, FilePage, FileTarget } from "../shared/files"
import type { ErrorCode } from "../shared/ipc"
import "./file-browser.css"

type Props = { ko: boolean; target: FileTarget; onOpen: (entry: FileEntry) => void }

// 파일명의 방향 제어 문자가 확장자나 일치 위치를 바꿔 보이지 않게 한다.
function display(path: string) {
  return path.replace(
    /\p{Bidi_Control}/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )
}

function Recovery({ ko, target, onOpen }: Props) {
  const { projectId, workspaceId } = target
  const [paths, setPaths] = useState<string[] | null>()
  useEffect(() => {
    if (paths !== undefined) return
    let current = true
    window.desktop.files.pending({ projectId, workspaceId }).then(
      (reply) => {
        if (current) setPaths(reply.ok ? reply.data : null)
      },
      () => {
        if (current) setPaths(null)
      },
    )
    return () => {
      current = false
    }
  }, [projectId, workspaceId, paths])
  if (paths === undefined) return <p role="status">{ko ? "편집본 확인 중…" : "Checking drafts…"}</p>
  if (!paths)
    return (
      <div className="actions">
        <p role="alert">
          {ko ? "복구할 편집본을 확인하지 못했습니다." : "Could not check for drafts."}
        </p>
        <button type="button" className="secondary" onClick={() => setPaths(undefined)}>
          {ko ? "다시 시도" : "Retry"}
        </button>
      </div>
    )
  if (!paths.length) return null
  const title = ko ? "복구할 편집본" : "Drafts to recover"
  return (
    <section aria-label={title} className="file-recovery">
      <h2>{title}</h2>
      {paths.map((path) => (
        <button
          key={path}
          className="file-row"
          type="button"
          aria-label={`${ko ? "편집본 복구" : "Recover draft"}: ${display(path)}`}
          onClick={() => onOpen({ path, directory: false })}
        >
          <FileClock aria-hidden="true" />
          <bdi>{display(path)}</bdi>
        </button>
      ))}
    </section>
  )
}

function FolderRow({ path, ...props }: Props & { path: string }) {
  const [expanded, toggle] = useState(false)
  const Icon = expanded ? FolderOpen : Folder
  return (
    <li>
      <button
        type="button"
        className="file-row"
        aria-expanded={expanded}
        title={display(path)}
        onClick={() => toggle(!expanded)}
      >
        <ChevronRight aria-hidden="true" />
        <Icon aria-hidden="true" />
        <bdi>{display(path.slice(path.lastIndexOf("/") + 1))}</bdi>
      </button>
      {expanded && <Listing {...props} folder={path} />}
    </li>
  )
}

function issue(code: ErrorCode, ko: boolean) {
  switch (code) {
    case "stale":
    case "conflict":
      return ko
        ? "결과가 오래되었습니다. 처음부터 다시 읽으세요."
        : "Results are out of date. Start again."
    case "cancelled":
      return ko ? "조회를 중단했습니다." : "Stopped loading."
    case "busy":
      return ko
        ? "다른 조회가 끝난 뒤 다시 시도하세요."
        : "Wait for another request to finish, then retry."
    case "denied":
      return ko
        ? "신뢰 상태와 폴더 접근 권한을 확인하세요."
        : "Check workspace trust and folder permissions."
    case "notFound":
      return ko
        ? "폴더를 찾을 수 없습니다. 목록을 새로 고치세요."
        : "Folder not found. Refresh the list."
    default:
      return ko
        ? "파일을 읽지 못했습니다. 경로와 접근 권한을 확인하세요."
        : "Could not read files. Check paths and permissions."
  }
}

function Summary({ ko, page, search }: { ko: boolean; page: FilePage; search: boolean }) {
  const { items, skipped, unsupported, truncated } = page
  return (
    <div role="status">
      {!items.length && !truncated && (
        <p>
          {search
            ? ko
              ? "일치하는 결과가 없습니다."
              : "No matches found."
            : ko
              ? "표시할 항목이 없습니다."
              : "No items to show."}
        </p>
      )}
      {(skipped > 0 || unsupported > 0) && (
        <p className="file-warning">
          {skipped > 0 &&
            (ko
              ? `생략 ${skipped}개 (링크·보호 경로 등)`
              : `Skipped ${skipped} (links, protected paths, etc.)`)}
          {skipped > 0 && unsupported > 0 && " · "}
          {unsupported > 0 &&
            (ko
              ? `미지원 ${unsupported}개 (형식·크기·깊이)`
              : `Unsupported ${unsupported} (format, size or depth)`)}
        </p>
      )}
      {truncated && <p>{ko ? "일부만 읽었습니다." : "Only part of the list was read."}</p>}
    </div>
  )
}

function Listing({
  query = "",
  folder = "",
  ...props
}: Props & { query?: string; folder?: string }) {
  const { ko, target, onOpen } = props
  const { projectId, workspaceId } = target
  const [state, setState] = useState<ErrorCode | { loading: boolean; page?: FilePage }>({
    loading: true,
  })
  const loading = typeof state !== "string" && state.loading
  const page = typeof state === "string" ? undefined : state.page
  useEffect(() => {
    if (!loading) return
    const api = window.desktop.files
    const scan = { projectId, workspaceId, scanId: crypto.randomUUID() }
    const input = { ...scan, cursor: page?.next }
    let active = true
    const request = query ? api.search({ ...input, query }) : api.list({ ...input, folder })
    request.then(
      (reply) => {
        if (!active) return
        active = false
        if (!reply.ok) return setState(reply.error.code)
        const next = reply.data
        setState({
          loading: false,
          page: page
            ? {
                ...next,
                items: page.items.concat(next.items),
                skipped: page.skipped + next.skipped,
                unsupported: page.unsupported + next.unsupported,
              }
            : next,
        })
      },
      () => {
        if (active) setState("disconnected")
        active = false
      },
    )
    return () => {
      if (!active) return
      active = false
      void api.cancel(scan).catch(() => false)
    }
  }, [projectId, workspaceId, query, folder, page, loading])
  const title = query ? (ko ? "검색 결과" : "Search results") : ko ? "폴더 트리" : "Folder tree"
  return (
    <section
      className={folder ? "file-nested" : "file-root"}
      aria-label={folder ? display(folder) : title}
    >
      {!folder && <h2>{title}</h2>}
      {page && (
        <ul>
          {page.items.map((item) =>
            item.directory ? (
              <FolderRow key={item.path} {...props} path={item.path} />
            ) : (
              <li key={`${item.path}:${item.line}:${item.column}`}>
                <button
                  type="button"
                  className={query ? "file-row file-hit" : "file-row file-leaf"}
                  title={display(item.path)}
                  onClick={() => onOpen(item)}
                >
                  <FileText aria-hidden="true" />
                  <bdi>
                    {display(query ? item.path : item.path.slice(item.path.lastIndexOf("/") + 1))}
                  </bdi>
                  {query && (
                    <span>
                      {item.line ? `${item.line}:${item.column}` : ko ? "파일 이름" : "File name"}
                    </span>
                  )}
                </button>
              </li>
            ),
          )}
        </ul>
      )}
      {loading ? (
        <div className="actions">
          <p role="status">
            {query ? (ko ? "검색 중…" : "Searching…") : ko ? "읽는 중…" : "Loading…"}
          </p>
          <button type="button" onClick={() => setState("cancelled")}>
            <Square aria-hidden="true" />
            {ko ? "중단" : "Stop"}
          </button>
        </div>
      ) : typeof state === "string" ? (
        <div className="actions">
          <p role={state === "cancelled" ? "status" : "alert"}>{issue(state, ko)}</p>
          <button type="button" className="secondary" onClick={() => setState({ loading: true })}>
            {ko ? "다시 시도" : "Retry"}
          </button>
        </div>
      ) : (
        page &&
        (!page.items.length ||
          page.next ||
          page.truncated ||
          page.skipped > 0 ||
          page.unsupported > 0) && (
          <div className="actions">
            <Summary ko={ko} page={page} search={!!query} />
            {page.next && (
              <button
                type="button"
                className="secondary"
                onClick={() => setState({ loading: true, page })}
              >
                {ko ? "다음 페이지" : "Next page"}
              </button>
            )}
          </div>
        )
      )}
    </section>
  )
}

function WorkspaceFiles({ epoch, ...props }: Props & { epoch: number }) {
  const { ko } = props
  const [text, setText] = useState("")
  const [query, setQuery] = useState<string | undefined>("")
  const [refresh, reload] = useState(0)
  const label = ko ? "파일 이름과 내용 검색" : "Search file names and contents"
  const action = ko ? "파일 검색" : "Search files"
  const reset = ko ? "새로 고침" : "Refresh"
  const input = useRef<HTMLInputElement>(null)
  const previous = useRef(epoch)
  useEffect(() => {
    if (previous.current !== epoch && document.activeElement === document.body)
      input.current?.focus()
    previous.current = epoch
  }, [epoch])
  function search() {
    if (!text) return
    setQuery(text)
    if (text === query) reload((n) => n + 1)
  }
  function navigate(event: KeyboardEvent<HTMLFieldSetElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    const { key, target, currentTarget } = event
    if (key === "Escape" && text) {
      event.preventDefault()
      setText("")
      setQuery("")
      input.current?.focus()
    } else if (key === "Enter" && target === input.current) {
      event.preventDefault()
      if (!event.repeat) search()
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      const down = key === "ArrowDown"
      const buttons = currentTarget.querySelectorAll<HTMLButtonElement>(
        target === input.current ? ".file-root button" : ".file-scroll button",
      )
      const at = Array.prototype.indexOf.call(buttons, target)
      const next = at < 0 ? (down ? 0 : buttons.length - 1) : at + (down ? 1 : -1)
      event.preventDefault()
      ;(buttons[next] ?? input.current)?.focus()
    } else if (
      target instanceof HTMLButtonElement &&
      (key === "ArrowLeft" || key === "ArrowRight")
    ) {
      const expand = key === "ArrowRight"
      if (target.ariaExpanded === (expand ? "false" : "true")) target.click()
      else if (key === "ArrowLeft")
        target.closest(".file-nested")?.parentElement?.querySelector("button")?.focus()
      else if (target.ariaExpanded === "true")
        target.nextElementSibling?.querySelector("button")?.focus()
    }
  }
  return (
    <fieldset
      className="file-browser"
      aria-label={ko ? "파일 탐색" : "File browser"}
      onKeyDown={navigate}
    >
      <header>
        <input
          ref={input}
          type="search"
          aria-label={label}
          placeholder={ko ? "파일 이름과 내용 검색" : "Name or contents"}
          spellCheck={false}
          autoComplete="off"
          maxLength={256}
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setQuery(event.target.value ? undefined : "")
          }}
        />
        <button
          type="button"
          className="icon-button"
          title={action}
          aria-label={action}
          disabled={!text}
          onClick={search}
        >
          <Search aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button"
          title={reset}
          aria-label={reset}
          onClick={() => reload((n) => n + 1)}
        >
          <RefreshCw aria-hidden="true" />
        </button>
      </header>
      <div className="file-scroll" key={`${epoch}:${refresh}`}>
        <Recovery {...props} />
        {query === undefined ? (
          <p className="hint">{ko ? "Enter 키로 검색하세요." : "Press Enter to search."}</p>
        ) : (
          <Listing key={query} {...props} query={query} />
        )}
      </div>
    </fieldset>
  )
}

export function FileBrowser(props: Props & { epoch: number }) {
  const { projectId, workspaceId } = props.target
  return <WorkspaceFiles key={`${projectId}:${workspaceId}`} {...props} />
}
