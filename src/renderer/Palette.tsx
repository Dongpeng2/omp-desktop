import { Search, X } from "lucide-react"
import {
  type KeyboardEventHandler,
  type ReactNode,
  type SyntheticEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { ModelChoice, Options } from "../shared/chat"

export function Modal({
  title,
  children,
  onClose,
  onKeyDown,
  className,
}: {
  title: string
  children: ReactNode
  onClose: (event: SyntheticEvent<HTMLDialogElement>) => void
  onKeyDown?: KeyboardEventHandler<HTMLDialogElement>
  className?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={className}
      aria-label={title}
      onCancel={onClose}
      onKeyDown={onKeyDown}
    >
      {children}
    </dialog>
  )
}

export function Close({ ko, onClose }: { ko: boolean; onClose: () => void }) {
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={ko ? "닫기" : "Close"}
      title={ko ? "닫기" : "Close"}
      onClick={onClose}
    >
      <X aria-hidden="true" />
    </button>
  )
}

type Command = { key?: string; title: string; shortcut?: string; run?: () => void; fixed?: boolean }

type ModelPicker = {
  options: Options
  choose: (model: ModelChoice) => void
  confirmModel?: () => void
}
export type RenderPalette = (picker?: ModelPicker) => ReactNode

const modelPage = 30

function modelResults(
  ko: boolean,
  { options, choose, confirmModel }: ModelPicker,
  query: string,
  limit: number,
) {
  const matches: Command[] = []
  const command = ko ? "모델 변경" : "Change model"
  const terms = /^(모델|변경|change|model)$/.test(query)
    ? null
    : query.replace(/^(모델\s+변경|change\s+model)(?=\s|$)/, "").match(/\S+/g)
  for (const { provider, id, name } of options.models) {
    const label = `${provider}/${id}`
    if (terms) {
      const text = `${label} ${name}`.toLowerCase()
      if (!terms.every((term) => text.includes(term))) continue
    }
    const current = provider === options.model.provider && id === options.model.id
    const status = current ? (ko ? " (현재)" : " (Current)") : ""
    const detail = name.toLowerCase() === id.toLowerCase() ? "" : ` · ${name}`
    matches.push({
      key: JSON.stringify([provider, id]),
      title: `${command} · ${label}${detail}${status}`,
      run: current ? confirmModel : () => choose({ provider, id }),
    })
    if (matches.length > limit) break
  }
  return matches
}

export function Palette({
  ko,
  commands,
  sessionStatus,
  picker,
  onClose,
}: {
  ko: boolean
  commands: Command[]
  sessionStatus?: "loading" | "failed"
  picker?: ModelPicker
  onClose: () => void
}) {
  const [search, setSearch] = useState("")
  const [limit, setLimit] = useState(modelPage)
  const [selected, setSelected] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  const query = search.trim().toLowerCase()
  const results = commands.filter(({ title }) => title.toLowerCase().includes(query))
  const models = picker && query ? modelResults(ko, picker, query, limit) : []
  const next = models.length > limit ? models.pop() : undefined
  results.push(...models)
  const more = {
    title: ko ? "모델 더 보기" : "Show more models",
    run() {
      setLimit(limit + modelPage)
      setSelected(next?.key)
      input.current?.focus()
    },
  }
  if (next) results.push(more)
  // 세션 전환이나 응답 도착으로 목록이 바뀌어도 같은 순번의 다른 명령은 실행하지 않는다.
  // 세션보다 앞에 있는 고정 명령은 조회가 끝나도 다른 결과로 바뀌지 않는다.
  const first =
    sessionStatus && !results[0]?.fixed ? undefined : (results[0]?.key ?? results[0]?.title)
  useLayoutEffect(() => {
    if (selected === undefined && first) setSelected(first)
  }, [selected, first])
  const cursor =
    selected === undefined
      ? first
        ? 0
        : -1
      : results.findIndex((cmd) => (cmd.key ?? cmd.title) === selected)
  const run = (command: Command) => {
    if (!command.run) return
    if (command !== more) onClose()
    command.run()
  }
  return (
    <Modal title={ko ? "명령 팔레트" : "Command palette"} onClose={onClose} className="palette">
      <div className="command-search">
        <Search aria-hidden="true" />
        <input
          ref={input}
          type="search"
          aria-label={ko ? "명령 검색" : "Search commands"}
          placeholder={ko ? "명령 검색…" : "Search commands…"}
          autoComplete="off"
          spellCheck={false}
          value={search}
          onChange={(event) => {
            setSearch(event.target.value)
            setLimit(modelPage)
            setSelected(undefined)
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Escape") {
              event.preventDefault()
              onClose()
            } else if (event.key === "Enter" && results[cursor]) {
              event.preventDefault()
              run(results[cursor])
            } else if (results.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault()
              const step = event.key === "ArrowDown" ? 1 : -1
              const start = cursor < 0 && step < 0 ? 0 : cursor
              const item = results[(start + step + results.length) % results.length]
              setSelected(item?.key ?? item?.title)
            }
          }}
        />
        <Close ko={ko} onClose={onClose} />
      </div>
      <div className="command-results">
        {sessionStatus && (
          <p role={sessionStatus === "failed" ? "alert" : "status"} className="hint">
            {sessionStatus === "loading"
              ? ko
                ? "세션 확인 중…"
                : "Loading sessions…"
              : ko
                ? "세션을 불러오지 못했습니다. 팔레트를 다시 열어 주세요."
                : "Could not load sessions. Reopen the palette to retry."}
          </p>
        )}
        {results.map((cmd, index) => (
          <button
            key={cmd.key ?? cmd.title}
            type="button"
            ref={
              cursor === index ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined
            }
            aria-current={cursor === index}
            disabled={!cmd.run}
            onClick={() => run(cmd)}
            title={cmd.title}
          >
            <bdi className="truncate">{cmd.title}</bdi>
            {cmd.shortcut && <kbd>{cmd.shortcut}</kbd>}
          </button>
        ))}
        {(!sessionStatus || cursor >= 0) && (
          <p role="status" className={results.length ? "sr-only" : "hint"}>
            {results[cursor]?.title ??
              (results.length
                ? ko
                  ? "명령을 다시 선택하세요."
                  : "Select a command again."
                : ko
                  ? "일치하는 명령이 없습니다."
                  : "No matching commands.")}
          </p>
        )}
      </div>
    </Modal>
  )
}
