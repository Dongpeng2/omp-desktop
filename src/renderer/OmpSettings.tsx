import { useEffect, useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import type { SettingVersion } from "../shared/runtime-api"
import { findSettings } from "../shared/settings-catalog"
import type { SettingDefinition } from "../shared/settings-definitions"

import { restoreFocus } from "./SettingsDialog"

const categories = {
  appearance: ["외관", "Appearance"],
  model: ["모델", "Model"],
  interaction: ["상호작용", "Interaction"],
  context: ["컨텍스트", "Context"],
  memory: ["메모리", "Memory"],
  files: ["파일", "Files"],
  shell: ["셸", "Shell"],
  tools: ["도구", "Tools"],
  tasks: ["작업", "Tasks"],
  providers: ["제공자", "Providers"],
} satisfies Record<SettingDefinition["tab"], [string, string]>

type Props = { ko: boolean; candidateId?: string }

export default function OmpSettings({ ko, candidateId }: Props) {
  if (!candidateId)
    return (
      <p role="status" className="hint">
        {ko ? "OMP 준비에서 설치본을 연결하세요." : "Connect an installation in Set up OMP."}
      </p>
    )
  return <SelectedMenu key={candidateId} ko={ko} candidateId={candidateId} />
}

function SelectedMenu({ ko, candidateId }: Required<Props>) {
  const [source, setSource] = useState<{ version: SettingVersion } | ErrorCode>()
  useEffect(() => {
    if (source) return
    let active = true
    window.desktop.runtime.settingsSource({ candidateId }).then(
      (result) => {
        if (active) setSource(result.ok ? result.data : result.error.code)
      },
      () => {
        if (active) setSource("io")
      },
    )
    return () => {
      active = false
    }
  }, [candidateId, source])
  if (!source)
    return (
      <p role="status" className="hint">
        {ko ? "OMP 설치본 확인 중…" : "Checking your OMP installation…"}
      </p>
    )
  if (typeof source !== "string") return <Menu ko={ko} version={source.version} />
  const stale = source === "stale" || source === "disconnected"
  return (
    <div className="actions justify-between">
      <p className="feedback" role="alert">
        {source === "unsupported"
          ? ko
            ? "지원하지 않는 설치본입니다."
            : "This OMP installation isn’t supported."
          : stale
            ? ko
              ? "OMP 준비에서 설치본을 다시 연결하세요."
              : "Reconnect your installation in Set up OMP."
            : ko
              ? "설치본을 확인할 수 없습니다."
              : "Could not check your OMP installation."}
      </p>
      <button
        type="button"
        className="secondary"
        ref={restoreFocus}
        onClick={() => setSource(undefined)}
      >
        {ko ? "다시 확인" : "Check again"}
      </button>
    </div>
  )
}

function Menu({ ko, version }: { ko: boolean; version: SettingVersion }) {
  const [query, setQuery] = useState("")
  const [tab, setTab] = useState("all")
  const label = ko ? "OMP 설정 검색" : "Search OMP settings"
  const regular: SettingDefinition[] = []
  const conditional: SettingDefinition[] = []
  for (const row of findSettings(version, query) ?? []) {
    if (tab !== "all" && row.tab !== tab) continue
    if (row.condition) conditional.push(row)
    else regular.push(row)
  }
  const count = regular.length + conditional.length
  return (
    <div className="min-w-0 wrap-anywhere break-keep">
      <p className="hint">
        OMP {version} ·{" "}
        {ko
          ? "확인한 CLI 메뉴이며 현재 설정값은 아닙니다. CLI 테마는 Desktop 테마와 별개입니다."
          : "Menu at last check, not your current settings. CLI themes don’t change the Desktop theme."}
      </p>
      <div className="sticky top-0 z-10 bg-(--bg) pt-3 pb-2 border-b border-(--line)">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
          <input
            type="search"
            className="min-w-0"
            aria-label={label}
            placeholder={label}
            spellCheck={false}
            autoComplete="off"
            ref={restoreFocus}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            aria-label={ko ? "설정 분류" : "Settings category"}
            value={tab}
            onChange={(e) => setTab(e.target.value)}
          >
            <option value="all">{ko ? "모든 분류" : "All categories"}</option>
            {Object.entries(categories).map(([id, names]) => (
              <option key={id} value={id}>
                {names[ko ? 0 : 1]}
              </option>
            ))}
          </select>
        </div>
        <p className="hint mt-2" role="status">
          {count
            ? ko
              ? `항목 ${count}개`
              : `${count} ${count === 1 ? "item" : "items"}`
            : ko
              ? "일치하는 항목이 없습니다."
              : "No matching settings."}
        </p>
      </div>
      {!!regular.length && (
        <ul className="divide-y divide-(--line) select-text">
          {regular.map((row) => (
            <MenuRow key={row.id} row={row} ko={ko} />
          ))}
        </ul>
      )}
      {!!conditional.length && (
        <section className="mt-3">
          <h2>{ko ? "조건에 따라 표시되는 항목" : "Conditional settings"}</h2>
          <ul className="divide-y divide-(--line) select-text">
            {conditional.map((row) => (
              <MenuRow key={row.id} row={row} ko={ko} />
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

function MenuRow({ ko, row }: { ko: boolean; row: SettingDefinition }) {
  const [open, setOpen] = useState(false)
  return (
    <li>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer scroll-mt-24 py-2 rounded-(--row-radius) hover:bg-(--side) marker:text-(--muted)">
          <span className="inline-flex w-[calc(100%-1.5rem)] flex-wrap justify-between items-baseline align-top gap-x-3">
            <span>{ko ? row.ko : row.label}</span>
            <code className="hint min-w-0">{row.id}</code>
            {row.condition && (
              <span className="hint w-full">
                {ko ? "표시 조건 미확인" : "Visibility not verified"}
              </span>
            )}
          </span>
        </summary>
        {open && (
          <div className="grid gap-1 pl-4 pb-3 scroll-mt-24">
            {ko && <p lang="en">{row.label}</p>}
            {row.warning && (
              <p className="text-(--warning) scroll-mt-24">
                {ko
                  ? "제공자가 이 요청 방식을 오용으로 판단해 계정을 제한할 수 있습니다."
                  : row.warning}
              </p>
            )}
            {row.description && (
              <p className="hint" lang="en">
                {row.description}
              </p>
            )}
            {row.evidence === "runtime" ? (
              <p>{ko ? "실행 중에 선택지가 정해집니다." : "Choices depend on the running CLI."}</p>
            ) : (
              row.choices &&
              !row.secret && (
                <p>
                  {ko ? "선택지: " : "Choices: "}
                  {row.choices.map(([, label]) => label).join(" · ")}
                </p>
              )
            )}
          </div>
        )}
      </details>
    </li>
  )
}
