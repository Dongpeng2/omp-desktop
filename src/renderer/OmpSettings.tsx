import { Fragment, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import {
  booleanPreviewKeys,
  type RecordedSettings,
  type SettingChange,
  type SettingComparison,
  type SettingRecord,
  type SettingVersion,
  singleRecord,
  symbolPresets,
} from "../shared/runtime-api"
import { recordDefinition } from "../shared/setting-record"
import { findSettings } from "../shared/settings-catalog"
import { type SettingDefinition, settings } from "../shared/settings-definitions"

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

type Props = {
  ko: boolean
  candidateId?: string
  target?: { projectId: string; workspaceId: string }
}
type Selected = Props & { candidateId: string }

export default function OmpSettings({ ko, candidateId, target }: Props) {
  if (!candidateId)
    return (
      <p role="status" className="hint">
        {ko ? "OMP 준비에서 설치본을 연결하세요." : "Connect an installation in Set up OMP."}
      </p>
    )
  return <SelectedMenu key={candidateId} ko={ko} candidateId={candidateId} target={target} />
}

function SelectedMenu({ ko, candidateId, target }: Selected) {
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
  if (typeof source !== "string")
    return <Menu ko={ko} candidateId={candidateId} target={target} version={source.version} />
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

const increment = (n: number) => n + 1

function Menu({ ko, version, candidateId, target }: Selected & { version: SettingVersion }) {
  const [query, setQuery] = useState("")
  const [tab, setTab] = useState("all")
  // Remount only the previous reader so late results are discarded without moving focus.
  const [itemKey, clearItem] = useReducer(increment, 0)
  const [tableKey, clearTable] = useReducer(increment, 0)
  const label = ko ? "OMP 설정 검색" : "Search OMP settings"
  const regular: SettingDefinition[] = []
  const conditional: SettingDefinition[] = []
  for (const row of findSettings(version, query) ?? []) {
    if (tab !== "all" && row.tab !== tab) continue
    if (row.condition) conditional.push(row)
    else regular.push(row)
  }
  const count = regular.length + conditional.length
  const inspect = target && {
    candidateId,
    target,
    version,
    clearTable,
    context: JSON.stringify([
      candidateId,
      version,
      target.projectId,
      target.workspaceId,
      tab,
      query,
      itemKey,
    ]),
  }
  const renderRow = (row: SettingDefinition) => (
    <MenuRow key={row.id} row={row} ko={ko} inspect={inspect} />
  )
  return (
    <div className="min-w-0 wrap-anywhere break-keep">
      <p className="hint">
        OMP {version} ·{" "}
        {ko
          ? "확인한 CLI 메뉴이며 현재 설정값은 아닙니다. CLI 테마는 Desktop 테마와 별개입니다."
          : "Menu at last check, not your current settings. CLI themes don’t change the Desktop theme."}
      </p>
      {target && (
        <SavedSettings
          key={JSON.stringify([target.projectId, target.workspaceId, tableKey, query, tab])}
          clearItem={clearItem}
          ko={ko}
          candidateId={candidateId}
          target={target}
        />
      )}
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
        <ul className="divide-y divide-(--line) select-text">{regular.map(renderRow)}</ul>
      )}
      {!!conditional.length && (
        <section className="mt-3">
          <h2>{ko ? "조건에 따라 표시되는 항목" : "Conditional settings"}</h2>
          <ul className="divide-y divide-(--line) select-text">{conditional.map(renderRow)}</ul>
        </section>
      )}
    </div>
  )
}

function MenuRow({
  ko,
  row,
  inspect,
}: {
  ko: boolean
  row: SettingDefinition
  inspect?: Inspection
}) {
  const [open, setOpen] = useState(false)
  return (
    <li>
      <details name="omp-setting" onToggle={(e) => setOpen(e.currentTarget.open)}>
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
            {inspect && recordDefinition(row.id, inspect.version) && (
              <SingleRecord key={inspect.context} row={row} ko={ko} inspect={inspect} />
            )}
          </div>
        )}
      </details>
    </li>
  )
}

type FileRecords = RecordedSettings["global"]
const fields = ([...booleanPreviewKeys, "symbolPreset"] as const).map((id) => {
  const row = settings.find((item) => item.id === id)
  if (!row) throw Error("Missing setting")
  return { id, ko: row.ko, label: row.label }
})

function options(id: SettingChange["id"]): SettingChange[] {
  if (id === "symbolPreset") return [...symbolPresets, null].map((value) => ({ id, value }))
  return [true, false, null].map((value) => ({ id, value }))
}

function valueLabel(value: FileRecords[keyof FileRecords], ko: boolean) {
  switch (value) {
    case true:
      return ko ? "켬" : "On"
    case false:
      return ko ? "끔" : "Off"
    case "absent":
      return ko ? "파일 없음" : "No file"
    case "unset":
      return ko ? "미지정" : "Not set"
    case "unknown":
      return ko ? "확인 필요" : "Check value"
    case "ascii":
      return "ASCII"
    case "nerd":
      return "Nerd Font"
    case "unicode":
      return "Unicode"
  }
}

type Inspection = {
  candidateId: string
  target: NonNullable<Props["target"]>
  version: SettingVersion
  context: string
  clearTable: () => void
}

function SingleRecord({
  row,
  ko,
  inspect,
}: {
  row: SettingDefinition
  ko: boolean
  inspect: Inspection
}) {
  const [record, setRecord] = useState<SettingRecord | "pending" | "failed">()
  const section = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const view = section.current
    if (record && record !== "pending" && view?.contains(document.activeElement))
      view.scrollIntoView?.({ block: "nearest" })
  }, [record])
  const { candidateId, target, version } = inspect
  const { id } = row
  async function check() {
    inspect.clearTable()
    setRecord("pending")
    try {
      const result = await window.desktop.runtime.settingRecord({ candidateId, ...target, id })
      setRecord(
        result.ok &&
          result.data.id === id &&
          recordDefinition(id, version) === row &&
          singleRecord.safeParse(result.data).success
          ? result.data
          : "failed",
      )
    } catch {
      setRecord("failed")
    }
  }
  function label(value: SettingRecord["project"]) {
    if (value === "outside") return ko ? "메뉴 밖 숫자" : "Number outside menu"
    return typeof value === "number" ? row.choices?.[value]?.[1] : valueLabel(value, ko)
  }
  const pending = record === "pending"
  return (
    <div className="grid gap-2 mt-1 scroll-mt-24" ref={section}>
      <button
        type="button"
        className="secondary justify-self-start scroll-mt-24"
        aria-disabled={pending}
        onClick={() => {
          if (!pending) void check()
        }}
      >
        {pending
          ? ko
            ? "확인 중…"
            : "Checking…"
          : record
            ? ko
              ? "이 항목 다시 확인"
              : "Check this record again"
            : ko
              ? "이 항목의 기록 확인"
              : "Check this record"}
      </button>
      {record === "failed" && (
        <p role="alert" className="feedback">
          {ko
            ? "설치본과 프로젝트 선택, 설정 파일을 다시 확인하세요."
            : "Check your installation, project selection and configuration files."}
        </p>
      )}
      {typeof record === "object" && (
        <>
          <fieldset
            aria-label={ko ? "config.yml 기록" : "config.yml records"}
            className="grid min-w-0 grid-cols-2 gap-3 border-y border-(--line) py-2"
          >
            <div>
              <p className="hint">{ko ? "전역" : "Global"}</p>
              {label(record.global)}
            </div>
            <div>
              <p className="hint">{ko ? "프로젝트" : "Project"}</p>
              {label(record.project)}
            </div>
          </fieldset>
          <p role="status" className="hint">
            {ko
              ? "config.yml 기록입니다. 프로젝트 기록의 적용 여부는 확인할 수 없습니다."
              : "config.yml records only. Project applicability is unknown."}
            {row.condition?.endsWith("NotProject") &&
              (ko
                ? " 프로젝트 기록은 CLI의 표시 조건에 영향을 줍니다."
                : " A project record affects visibility in the CLI.")}
          </p>
        </>
      )}
    </div>
  )
}

function SavedSettings({
  ko,
  candidateId,
  target,
  clearItem,
}: Required<Props> & { clearItem: () => void }) {
  const button = useRef<HTMLButtonElement>(null)
  const [records, setRecords] = useState<RecordedSettings | "pending" | "failed" | "unsupported">()
  async function check() {
    clearItem()
    setRecords("pending")
    try {
      const response = await window.desktop.runtime.recordedSettings({ candidateId, ...target })
      setRecords(response.ok ? response.data : "failed")
    } catch {
      setRecords("failed")
    }
  }
  const pending = records === "pending"
  return (
    <div className="mt-3">
      <div className="actions">
        <button
          type="button"
          className="secondary"
          ref={button}
          aria-expanded={!!records}
          aria-disabled={pending}
          onClick={() => {
            if (!pending) void check()
          }}
        >
          {pending
            ? ko
              ? "확인 중…"
              : "Checking…"
            : records
              ? ko
                ? "다시 확인"
                : "Check again"
              : ko
                ? "저장된 값 확인"
                : "Check saved values"}
        </button>
        {records && !pending && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              button.current?.focus()
              setRecords(undefined)
            }}
          >
            {ko ? "기록 숨기기" : "Hide records"}
          </button>
        )}
      </div>
      {(records === "failed" || records === "unsupported") && (
        <p className="feedback mt-2" role="alert">
          {records === "unsupported"
            ? ko
              ? "이 파일 형식은 변경을 미리 볼 수 없습니다."
              : "This change cannot be previewed in this file format."
            : ko
              ? "설치본과 프로젝트 선택, 설정 파일을 다시 확인하세요."
              : "Check your installation, project selection and configuration files."}
        </p>
      )}
      {records && typeof records !== "string" && (
        <>
          <p role="status" className="hint mt-2">
            {ko
              ? "네 항목의 파일 기록입니다. 실제 적용값과 다를 수 있습니다."
              : "Four values as saved. Effective settings may differ."}
          </p>
          <table
            className="recorded-roles select-text"
            aria-label={ko ? "저장된 설정 기록" : "Saved settings records"}
          >
            <colgroup>
              <col className="w-2/5" />
              <col span={2} />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">{ko ? "항목" : "Setting"}</th>
                <th scope="col">{ko ? "전역 config.yml 기록" : "Global config.yml record"}</th>
                <th scope="col">{ko ? "프로젝트 config.yml 기록" : "Project config.yml record"}</th>
              </tr>
            </thead>
            <RecordRows
              ko={ko}
              candidateId={candidateId}
              target={target}
              records={records}
              fail={(reason) => {
                button.current?.focus()
                setRecords(reason)
              }}
            />
          </table>
        </>
      )}
    </div>
  )
}

function RecordRows({
  ko,
  target,
  candidateId,
  records,
  fail,
}: Required<Props> & {
  records: RecordedSettings
  fail: (reason: "failed" | "unsupported") => void
}) {
  const [open, setOpen] = useState<SettingChange["id"]>()
  const [result, setResult] = useState<SettingComparison | "pending">()
  const group = useRef<HTMLFieldSetElement>(null)
  useLayoutEffect(() => {
    if (open && result !== "pending") group.current?.scrollIntoView?.({ block: "nearest" })
  }, [open, result])
  const pending = result === "pending"
  async function preview(change: SettingChange) {
    if (!open || pending) return
    setResult("pending")
    try {
      const response = await window.desktop.runtime.previewSetting({
        candidateId,
        ...target,
        ...change,
      })
      if (!group.current) return
      if (response.ok) setResult(response.data)
      else fail(response.error.code === "unsupported" ? "unsupported" : "failed")
    } catch {
      if (group.current) fail("failed")
    }
  }
  return (
    <tbody>
      {fields.map((row) => {
        const { id } = row
        const label = ko ? row.ko : row.label
        const saved = records.global[id]
        return (
          <Fragment key={id}>
            <tr>
              <th scope="row">
                {saved !== "absent" && saved !== "unknown" ? (
                  <button
                    type="button"
                    className="!p-0 text-(--accent) underline underline-offset-2"
                    aria-expanded={open === id}
                    aria-disabled={pending}
                    aria-label={`${label} · ${ko ? "전역 변경 비교" : "Compare global changes"}`}
                    onClick={() => {
                      if (pending) return
                      setResult(undefined)
                      setOpen(open === id ? undefined : id)
                    }}
                  >
                    {label}
                  </button>
                ) : (
                  label
                )}
              </th>
              <td>{valueLabel(saved, ko)}</td>
              <td>{valueLabel(records.project[id], ko)}</td>
            </tr>
            {open === id && (
              <tr>
                <td colSpan={3}>
                  <fieldset ref={group} className="grid min-w-0 gap-1" aria-label={label}>
                    <div className="actions">
                      <span className="hint">
                        {ko ? "전역 변경 미리보기" : "Preview global changes"}
                      </span>
                      {options(id).map((change) => (
                        <button
                          key={String(change.value)}
                          type="button"
                          className="secondary"
                          aria-disabled={pending}
                          onClick={() => void preview(change)}
                        >
                          {change.value === null
                            ? ko
                              ? "해제"
                              : "Unset"
                            : valueLabel(change.value, ko)}
                        </button>
                      ))}
                    </div>
                    <p role="status">
                      {pending
                        ? ko
                          ? "확인 중…"
                          : "Checking…"
                        : result && (
                            <>
                              {valueLabel(result.before, ko)} → {valueLabel(result.after, ko)}
                              {!result.changed && (ko ? " · 변경 없음" : " · No change")} ·{" "}
                              {ko ? "저장하지 않음" : "Not saved"}
                            </>
                          )}
                    </p>
                    {records.project[id] !== "absent" && records.project[id] !== "unset" && (
                      <p className="hint">
                        {ko
                          ? "프로젝트 기록이 우선할 수 있습니다. 적용 여부는 확인하지 않았습니다."
                          : "The project record may take precedence. Its effect is unverified."}
                      </p>
                    )}
                  </fieldset>
                </td>
              </tr>
            )}
          </Fragment>
        )
      })}
    </tbody>
  )
}
