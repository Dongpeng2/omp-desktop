import { Search, X } from "lucide-react"
import {
  type KeyboardEventHandler,
  type ReactNode,
  type SyntheticEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react"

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

export type Command = { title: string; shortcut?: string; run: () => void }

export function Palette({
  ko,
  commands,
  onClose,
}: {
  ko: boolean
  commands: Command[]
  onClose: () => void
}) {
  const [search, setSearch] = useState("")
  const [cursor, setCursor] = useState(0)
  const results = commands.filter(({ title }) =>
    title.toLowerCase().includes(search.trim().toLowerCase()),
  )
  const run = (command: Command) => {
    onClose()
    command.run()
  }
  return (
    <Modal title={ko ? "명령 팔레트" : "Command palette"} onClose={onClose} className="palette">
      <div className="command-search">
        <Search aria-hidden="true" />
        <input
          type="search"
          aria-label={ko ? "명령 검색" : "Search commands"}
          placeholder={ko ? "명령 검색…" : "Search commands…"}
          autoComplete="off"
          spellCheck={false}
          value={search}
          onChange={(event) => {
            setSearch(event.target.value)
            setCursor(0)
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
              setCursor(
                (cursor + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length,
              )
            }
          }}
        />
        <Close ko={ko} onClose={onClose} />
      </div>
      <div className="command-results">
        {results.map((cmd, index) => (
          <button
            key={cmd.title}
            type="button"
            ref={
              cursor === index ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined
            }
            aria-current={cursor === index}
            onClick={() => run(cmd)}
            title={cmd.title}
          >
            <bdi className="truncate">{cmd.title}</bdi>
            {cmd.shortcut && <kbd>{cmd.shortcut}</kbd>}
          </button>
        ))}
        <p role="status" className={results.length ? "sr-only" : "hint"}>
          {results[cursor]?.title ?? (ko ? "일치하는 명령이 없습니다." : "No matching commands.")}
        </p>
      </div>
    </Modal>
  )
}
