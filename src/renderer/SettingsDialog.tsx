import {
  Activity,
  BookOpen,
  Bot,
  Boxes,
  Download,
  Keyboard,
  Library,
  Network,
  Package,
  Search,
  SlidersHorizontal,
  SlidersVertical,
} from "lucide-react"
import { type ReactNode, useRef, useState } from "react"
import { Close, Modal } from "./Palette"
import { actionNames } from "./Preferences"

export function restoreFocus(control: HTMLElement | null) {
  // 조회 중 잃은 포커스만 돌려주고 다른 조작으로 이동한 사용자는 방해하지 않는다.
  if (document.activeElement === document.body) control?.focus()
}

export function categoryNames(ko: boolean) {
  return {
    settings: ko ? "일반" : "General",
    shortcuts: ko ? "단축키" : "Shortcuts",
    runtime: ko ? "OMP 준비" : "Set up OMP",
    ompSettings: ko ? "OMP 설정" : "OMP settings",
    catalog: ko ? "제공자·모델" : "Providers & models",
    rules: ko ? "프로젝트 규칙" : "Project rules",
    agents: ko ? "에이전트" : "Agents",
    skills: "Skills",
    mcp: "MCP",
    updates: ko ? "업데이트" : "Updates",
    diagnostics: ko ? "진단 센터" : "Diagnostics",
  }
}
export type SettingsPage = keyof ReturnType<typeof categoryNames>

function revealCategory(button: HTMLButtonElement | null) {
  if (!button) return
  const reveal = () => button.scrollIntoView?.({ block: "nearest" })
  reveal()
  window.addEventListener("resize", reveal)
  return () => window.removeEventListener("resize", reveal)
}

export function SettingsDialog({
  ko,
  page,
  onSelect,
  onClose,
  children,
}: {
  ko: boolean
  page: SettingsPage
  onSelect: (page: SettingsPage) => void
  onClose: () => void
  children: ReactNode
}) {
  const [search, setSearch] = useState("")
  const nav = useRef<HTMLElement>(null)
  const title = ko ? "설정" : "Settings"
  const label = ko ? "설정 검색" : "Search settings"
  const categories = categoryNames(ko)
  const query = search.trim().toLowerCase()
  const items = [
    [
      "settings",
      SlidersHorizontal,
      ko
        ? "언어 외관 테마 데스크톱 알림 소리 설정 파일 내보내기 가져오기"
        : "Language appearance theme desktop notifications sound settings file export import",
    ],
    ["shortcuts", Keyboard, Object.values(actionNames(ko)).join(" ")],
    ["runtime", Package, ko ? "설치 연결 업데이트 버전" : "Installation connection update version"],
    ["ompSettings", SlidersVertical, ko ? "CLI 설정 검색 분류" : "CLI settings search categories"],
    ["catalog", Boxes, ko ? "인증 로그인" : "Credentials login"],
    ["agents", Bot, ko ? "사용자 정의 프로젝트 도구" : "Custom definitions project tools"],
    [
      "rules",
      BookOpen,
      "AGENTS.md TDD SDD WORKLOG.md DOCUMENTATION.md HANDOFF.md " +
        (ko ? "초기화 문서 작업 기록 인수인계" : "Setup templates work log handoff documentation"),
    ],
    ["skills", Library, "스킬 SKILL.md .agents/skills"],
    ["mcp", Network, ko ? "프로젝트 서버 선언 mcp.json" : "Project server declarations mcp.json"],
    [
      "updates",
      Download,
      ko
        ? "Desktop 업데이트 채널 Stable Beta 버전 GitHub 계정 로그인"
        : "Desktop updates channel Stable Beta version GitHub account login",
    ],
    ["diagnostics", Activity, ko ? "보고서 오류" : "Report errors"],
  ] as const
  const matches = items.filter(([id, , words]) =>
    `${categories[id]} ${words}`.toLowerCase().includes(query),
  )
  if (query)
    matches.sort(
      ([a], [b]) =>
        Number(categories[b].toLowerCase() === query) -
        Number(categories[a].toLowerCase() === query),
    )
  return (
    <Modal title={title} onClose={onClose} className="settings">
      <aside className="settings-side">
        <div className="settings-title">{title}</div>
        <div className="settings-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            aria-label={label}
            placeholder={label}
            spellCheck={false}
            autoComplete="off"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              const first = nav.current?.querySelector("button")
              if (event.key === "ArrowDown") first?.focus()
              if (event.key === "Enter" && first) {
                event.preventDefault()
                first.focus()
                first.click()
              }
            }}
          />
        </div>
        <nav aria-label={ko ? "설정 분류" : "Settings categories"} ref={nav}>
          {matches.map(([id, Icon]) => (
            <button
              key={id}
              type="button"
              ref={page === id && !query ? revealCategory : undefined}
              aria-current={page === id ? "page" : undefined}
              data-group-start={!query && (id === "runtime" || id === "updates")}
              onClick={() => {
                setSearch("")
                onSelect(id)
              }}
            >
              <Icon aria-hidden="true" />
              {categories[id]}
            </button>
          ))}
          {!matches.length && (
            <p role="status" className="hint">
              {ko ? "일치하는 설정이 없습니다." : "No matching settings."}
            </p>
          )}
        </nav>
      </aside>
      <section className="settings-page" aria-labelledby="settings-heading">
        <header>
          <h1 id="settings-heading">{categories[page]}</h1>
          <Close ko={ko} onClose={onClose} />
        </header>
        <section
          className="settings-content"
          key={page}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: 검색·선택기는 방향키를 직접 쓰므로 긴 읽기 전용 목록의 스크롤 영역도 키보드로 진입해야 한다.
          tabIndex={0}
          aria-label={ko ? "설정 내용" : "Settings content"}
        >
          {children}
        </section>
      </section>
    </Modal>
  )
}
