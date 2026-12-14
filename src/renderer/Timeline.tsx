import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowDownToLine, ArrowUpToLine, Wrench } from "lucide-react"
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import Markdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import type { HighlighterCore } from "shiki/core"
import type { Message } from "../shared/session"
import "./timeline.css"

type Props = { ko: boolean; sessionId: string; messages: Message[]; stream?: string }

const grammars = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
}
type Language = keyof typeof grammars
const aliases: Record<string, Language> = {
  ts: "typescript",
  js: "javascript",
  py: "python",
  bash: "shellscript",
  sh: "shellscript",
  ps1: "powershell",
}

async function createHighlighter() {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark] =
    await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/themes/github-light.mjs"),
      import("shiki/themes/github-dark.mjs"),
    ])
  return createHighlighterCore({
    engine: createJavaScriptRegexEngine(),
    themes: [light.default, dark.default],
    langs: [],
  })
}

let highlighter: Promise<HighlighterCore> | undefined

const Highlight = memo(function Highlight({ lang, text }: { lang: Language; text: string }) {
  const [painted, setPainted] = useState<{ text: string; lang: Language; content: ReactNode }>()
  useEffect(() => {
    let active = true
    async function paint() {
      highlighter ??= createHighlighter()
      const shiki = await highlighter
      if (!shiki.getLoadedLanguages().includes(lang)) await shiki.loadLanguage(grammars[lang])
      if (!active) return
      const lines = shiki.codeToTokensWithThemes(text, {
        lang,
        themes: { light: "github-light", dark: "github-dark" },
        tokenizeMaxLineLength: 2048,
      })
      const content = lines.map((line, i) => [
        i ? "\n" : "",
        line.map(({ offset, content, variants }) => (
          <span
            key={offset}
            style={{
              color: `light-dark(${variants.light?.color ?? "currentColor"}, ${variants.dark?.color ?? "currentColor"})`,
            }}
          >
            {content}
          </span>
        )),
      ])
      setPainted({ text, lang, content })
    }
    // Highlighting is optional; keep the source readable if a grammar cannot load or tokenize.
    void paint().catch(() => {
      if (active) setPainted(undefined)
    })
    return () => {
      active = false
    }
  }, [text, lang])
  return <code>{painted?.text === text && painted.lang === lang ? painted.content : text}</code>
})

function Code({ name, children }: { name?: string; children: ReactNode }) {
  const lang = name && Object.hasOwn(aliases, name) ? aliases[name] : name
  if (
    lang &&
    Object.hasOwn(grammars, lang) &&
    typeof children === "string" &&
    children.length <= 32768
  )
    return <Highlight lang={lang as Language} text={children} />
  return <code>{children}</code>
}

const components: Components = {
  a: ({ children }) => <>{children}</>,
  img: ({ alt }) => <>{alt}</>,
  code: ({ className, children }) => (
    <Code name={className?.slice("language-".length).toLowerCase()}>{children}</Code>
  ),
}

export const Preview = memo(function Preview({
  text,
  language,
}: {
  text: string
  language: string
}) {
  if (language === "md" || language === "markdown") {
    return (
      <Markdown skipHtml remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </Markdown>
    )
  }
  return (
    <pre>
      <Code name={language}>{text}</Code>
    </pre>
  )
})

const Turn = memo(function Turn({
  ko,
  role,
  text,
  stopped,
  streaming,
}: Message & { ko: boolean; streaming?: boolean }) {
  const label =
    role === "user" ? (ko ? "나" : "You") : role === "assistant" ? "OMP" : ko ? "도구" : "Tool"
  return (
    <article className={role} aria-label={label} aria-busy={streaming}>
      <header>
        {role === "assistant" && <span className="mark" aria-hidden="true" />}
        {role === "tool" && <Wrench aria-hidden="true" />}
        {label}
        {stopped && <span className="stopped">{ko ? "중단됨" : "Stopped"}</span>}
        {streaming && <span className="streaming">{ko ? "응답 중" : "Streaming"}</span>}
      </header>
      <div>
        {role === "assistant" ? (
          <Preview text={text} language="md" />
        ) : role === "tool" && !text ? (
          ko ? (
            "저장된 이력에서는 결과 내용을 표시하지 않습니다."
          ) : (
            "Output is not shown in saved history."
          )
        ) : (
          text
        )}
      </div>
    </article>
  )
})

export function Timeline(props: Props) {
  return <Transcript key={props.sessionId} {...props} />
}

function Transcript({ ko, messages, stream }: Props) {
  const viewport = useRef<HTMLElement>(null)
  // Pages retain message objects; neither text nor position uniquely identifies a turn.
  const [keyOf] = useState(() => {
    const keys = new WeakMap<Message, number>()
    let next = 0
    return (message: Message | undefined) => {
      if (!message) return 0
      const key = keys.get(message)
      if (key !== undefined) return key
      keys.set(message, ++next)
      return next
    }
  })
  const getItemKey = useCallback(
    (i: number) => {
      const message = messages[i]
      return message ? keyOf(message) : `stream:${keyOf(messages[i - 1])}`
    },
    [messages, keyOf],
  )
  const list = useVirtualizer({
    count: messages.length + Number(stream !== undefined),
    getScrollElement: () => viewport.current,
    estimateSize: () => 100,
    getItemKey,
    anchorTo: "end",
    followOnAppend: true,
    overscan: 3,
  })
  const follow = useRef(true)
  const viewportHeight = list.scrollRect?.height
  const height = list.getTotalSize()
  useLayoutEffect(() => {
    // 원본 교체와 도구 카드 실측은 항목 수가 그대로여도 끝 위치를 바꾼다.
    if (height && viewportHeight && follow.current) list.scrollToEnd()
  }, [list, viewportHeight, height])
  const live: Message | undefined =
    stream === undefined ? undefined : { role: "assistant", text: stream }
  const start = ko ? "처음으로 이동" : "Jump to start"
  const end = ko ? "최신으로 이동" : "Jump to latest"
  return (
    <div className="timeline">
      <section
        ref={viewport}
        aria-label={ko ? "대화 이력" : "Conversation history"}
        onScroll={({ currentTarget: element }) => {
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 2
        }}
      >
        <div className="turns" style={{ height }}>
          {list.getVirtualItems().map(({ key, index, start }) => {
            const message = messages[index] ?? live
            return (
              <div
                key={key}
                ref={list.measureElement}
                data-index={index}
                style={{ transform: `translateY(${start}px)` }}
              >
                {message && <Turn ko={ko} {...message} streaming={message === live} />}
              </div>
            )
          })}
        </div>
      </section>
      {height > (list.scrollRect?.height ?? 0) && (
        <div className="timeline-jumps">
          <button
            type="button"
            className="icon-button"
            aria-label={start}
            title={start}
            onClick={() => list.scrollToOffset(0)}
          >
            <ArrowUpToLine />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={end}
            title={end}
            onClick={() => list.scrollToEnd()}
          >
            <ArrowDownToLine />
          </button>
        </div>
      )}
    </div>
  )
}
