import { ChartNoAxesColumn, RefreshCw } from "lucide-react"
import { useEffect, useState } from "react"
import type { ModelChoice } from "../shared/chat"
import type { Project } from "../shared/runtime"

import type { Snapshot } from "../shared/session"
import type { GroupUsage, LiveUsage, UsageReport } from "../shared/usage"
import { displayPath } from "./file-name"

import { Close, Modal } from "./Palette"
import "./usage.css"

function target({ generation, session: { projectId, workspaceId, sessionId } }: Snapshot) {
  return { projectId, workspaceId, sessionId, generation }
}
export type Meter = { generation: string; value: LiveUsage | null }

export function useMeter(
  active: Snapshot,
  ready: boolean,
  model: ModelChoice | undefined,
  thinking: string | undefined,
  phase: string,
  show?: (meter: Meter | undefined) => void,
) {
  useEffect(() => {
    if (!show) return
    if (!ready || phase === "unknown") return show({ generation: active.generation, value: null })
    show(undefined)
    if (phase === "starting") return
    let current = true
    const apply = (value: LiveUsage | null) => {
      if (current)
        show({
          generation: active.generation,
          value:
            value &&
            value.provider === model?.provider &&
            value.model === model.id &&
            (!thinking || value.thinking === thinking)
              ? value
              : null,
        })
    }
    const read = () =>
      window.desktop.usage.live(target(active)).then(
        (result) => apply(result.ok ? result.data : null),
        () => apply(null),
      )
    void read()
    return () => {
      current = false
    }
  }, [active, ready, model, thinking, phase, show])
}

const number = (value: number | null) => (value === null ? "—" : value.toLocaleString())
function summary(value: LiveUsage, ko: boolean) {
  const { context, input, output, agents } = value
  const used = context
    ? (context.tokens / context.window).toLocaleString(undefined, {
        style: "percent",
        maximumFractionDigits: 2,
      })
    : "—"
  return ko
    ? `컨텍스트 ${used} · 입력 ${number(input)} / 출력 ${number(output)} · 에이전트 ${agents === null ? "—" : `${agents}명`}`
    : `Context ${used} · In ${number(input)} / Out ${number(output)} · Agents ${number(agents)}`
}
export function UsageStatus({
  ko,
  value,
  open,
}: {
  ko: boolean
  value?: LiveUsage | null
  open: () => void
}) {
  const label = ko ? "사용량" : "Usage"
  const text = value
    ? summary(value, ko)
    : value === null
      ? ko
        ? "실시간 값 없음"
        : "Live data unavailable"
      : ko
        ? "사용량 확인 중…"
        : "Checking usage…"
  return (
    <button
      type="button"
      className="usage-status"
      aria-label={label}
      title={value ? `${value.provider}/${value.model} · ${value.thinking ?? "—"} · ${text}` : text}
      onClick={open}
    >
      <ChartNoAxesColumn />
      <span className="truncate">{text}</span>
      <span>{label}</span>
    </button>
  )
}

function UsageRow({ ko, title, item }: { ko: boolean; title: string; item: GroupUsage }) {
  const currency =
    item.cost !== null && item.currency
      ? `${item.cost.toLocaleString(undefined, { maximumFractionDigits: 8 })} ${item.currency}`
      : ko
        ? "미제공"
        : "Unavailable"
  const partial = item.incomplete > 0
  return (
    <tr>
      <th scope="row">
        <bdi>{title}</bdi>
        {partial && <span className="hint">{ko ? " · 일부" : " · Partial"}</span>}
      </th>
      <td>{number(item.input)}</td>
      <td>{number(item.output)}</td>
      <td>
        {number(item.cacheRead)} / {number(item.cacheWrite)}
      </td>
      <td>{number(item.total)}</td>
      <td>
        {currency}
        {item.cost !== null && item.unknownCosts > 0 && (ko ? " (일부)" : " (partial)")}
      </td>
    </tr>
  )
}

function projectLabels(projects: Project[]) {
  const labels = new Map<string, string>()
  const trusted = projects.filter((project) => project.trusted)
  const visible = (name: string) => name.trim().replace(/ +/g, " ")
  const byName = Map.groupBy(trusted, (project) => visible(project.name))
  const candidates = Map.groupBy(trusted, (project) => {
    const name = visible(project.name)
    if (byName.get(name)?.length === 1) return name
    const parent = project.displayPath.split("\\").at(-2)
    return parent ? `${name} · ${visible(parent)}` : project.displayPath
  })
  for (const [label, group] of candidates) {
    for (const project of group) {
      const title =
        label === visible(project.name)
          ? project.name
          : group.length > 1
            ? project.displayPath
            : label
      labels.set(project.projectId, displayPath(title))
    }
  }
  return labels
}

function Breakdown({
  ko,
  data,
  projects,
}: {
  ko: boolean
  data: UsageReport
  projects: Project[]
}) {
  const [dimension, setDimension] = useState<"providers" | "projects" | "sessions">("providers")
  const { totals, sources } = data
  const names = {
    providers: ko ? "제공자" : "Provider",
    projects: ko ? "프로젝트" : "Project",
    sessions: ko ? "세션" : "Session",
  }
  const stale = sources.filter((s) => s.stale)
  const labels = dimension === "projects" ? projectLabels(projects) : undefined
  const titles = new Map<string, string>()
  if (dimension === "sessions" || stale.length) {
    for (const [prefix, group] of Map.groupBy(sources, (s) => s.sessionId.slice(0, 8))) {
      for (const { sessionId, title } of group) {
        const name = title || (ko ? "새 세션" : "New session")
        titles.set(sessionId, `${displayPath(name)} · ${group.length === 1 ? prefix : sessionId}`)
      }
    }
  }
  const times = sources.flatMap((s) => (s.readAt === null ? [] : [s.readAt]))
  return (
    <>
      <fieldset className="actions usage-tabs" aria-label={ko ? "집계 기준" : "Group by"}>
        {(["providers", "projects", "sessions"] as const).map((id) => (
          <button
            type="button"
            aria-pressed={id === dimension}
            key={id}
            onClick={() => setDimension(id)}
          >
            {names[id]}
          </button>
        ))}
      </fieldset>
      {totals.all.count > 0 ? (
        <table aria-label={ko ? "토큰·비용" : "Tokens and cost"}>
          <thead>
            <tr>
              <th scope="col">{names[dimension]}</th>
              <th scope="col">{ko ? "입력" : "In"}</th>
              <th scope="col">{ko ? "출력" : "Out"}</th>
              <th scope="col">{ko ? "캐시 읽기 / 쓰기" : "Cache read / write"}</th>
              <th scope="col">{ko ? "합계" : "Total"}</th>
              <th scope="col">{ko ? "비용" : "Cost"}</th>
            </tr>
          </thead>
          <tbody>
            <UsageRow ko={ko} title={ko ? "전체" : "Total"} item={totals.all} />
            {totals[dimension].map((item) => {
              const key =
                "projectId" in item
                  ? item.projectId
                  : "sessionId" in item
                    ? item.sessionId
                    : item.provider
              const title =
                "projectId" in item
                  ? labels?.get(item.projectId)
                  : "sessionId" in item
                    ? titles.get(item.sessionId)
                    : item.provider
              return (
                <UsageRow
                  key={key}
                  ko={ko}
                  item={item}
                  title={title ?? (ko ? "미확인" : "Unknown")}
                />
              )
            })}
          </tbody>
        </table>
      ) : (
        <p role="status">{ko ? "확인한 사용 기록이 없습니다." : "No verified usage yet."}</p>
      )}
      <p className="hint">
        {ko
          ? "신뢰한 프로젝트의 로컬 대화와 보관함 · 청구 금액이 아닙니다."
          : "Local chats and archives in trusted projects. Not a bill."}
      </p>
      {times.length > 0 && (
        <p className="hint">
          {ko ? "확인 시각" : "Checked"} ·{" "}
          {new Date(times.reduce((a, b) => Math.min(a, b))).toLocaleString()}
        </p>
      )}
      {stale.length > 0 && (
        <details open>
          <summary>
            {ko ? `확인 필요 · ${stale.length}개 세션` : `Check ${stale.length} sessions`}
          </summary>
          {stale.map((s) => (
            <p key={s.sessionId} className="hint">
              <bdi>{titles.get(s.sessionId)}</bdi> ·{" "}
              {s.readAt === null
                ? ko
                  ? "미확인"
                  : "Not verified"
                : (ko ? "오래됨 · " : "Stale · ") + new Date(s.readAt).toLocaleString()}
            </p>
          ))}
        </details>
      )}
    </>
  )
}
export function UsageDialog({
  ko,
  active,
  connected,
  value,
  projects,
  onClose,
}: {
  ko: boolean
  active: Snapshot
  connected: boolean
  value?: LiveUsage | null
  projects: Project[]
  onClose: () => void
}) {
  const [result, setResult] = useState<UsageReport>()
  const [refresh, setRefresh] = useState(0)
  const [state, setState] = useState<"reading" | "ready" | "failed">("reading")
  const title = ko ? "사용량" : "Usage"
  const again = ko ? "새로 고침" : "Refresh"
  useEffect(() => {
    if (!connected) return
    if (refresh) setState("reading")
    let current = true
    const fail = () => {
      if (current) setState("failed")
    }
    void window.desktop.usage.report(target(active)).then((response) => {
      if (!response.ok) return fail()
      if (current) {
        setResult(response.data)
        setState("ready")
      }
    }, fail)
    return () => {
      current = false
    }
  }, [active, connected, refresh])
  return (
    <Modal title={title} className="usage" onClose={onClose}>
      <header className="actions">
        <h2>{title}</h2>
        <button
          type="button"
          className="icon-button"
          title={again}
          aria-label={again}
          disabled={state === "reading" || !connected}
          onClick={() => setRefresh((v) => v + 1)}
        >
          <RefreshCw />
        </button>
        <Close ko={ko} onClose={onClose} />
      </header>
      <div className="usage-content">
        <h3>{ko ? "현재 세션" : "Current session"}</h3>
        {connected && value ? (
          <>
            <p>
              <bdi>
                {value.provider}/{value.model}
              </bdi>
              {value.thinking && ` · ${value.thinking}`}
            </p>
            <p className="hint">{summary(value, ko)}</p>
          </>
        ) : (
          <p className="hint">
            {ko ? "실시간 정보를 확인할 수 없습니다." : "Live data unavailable."}
          </p>
        )}
        <h3>{ko ? "토큰·비용" : "Tokens and cost"}</h3>
        {!connected || state === "failed" ? (
          <p role="alert" className="feedback">
            {ko
              ? "기록을 갱신하지 못했습니다. 연결과 원본을 확인하세요."
              : "Could not refresh. Check the connection and local history."}
          </p>
        ) : (
          state === "reading" && (
            <p role="status">{ko ? "기록 확인 중…" : "Checking local history…"}</p>
          )
        )}
        {connected && result && <Breakdown ko={ko} data={result} projects={projects} />}
        <h3>{ko ? "구독 한도" : "Subscription limits"}</h3>
        <p className="hint">
          {ko
            ? "계정 확인 필요 · 이 연결에서 확인한 한도가 없습니다."
            : "Account not verified. No limits available for this connection."}
        </p>
      </div>
    </Modal>
  )
}
