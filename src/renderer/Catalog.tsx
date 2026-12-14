import { useMemo, useState } from "react"
import type { Catalog as CatalogData } from "../shared/catalog"
import type { ErrorCode } from "../shared/ipc"

function groupByProvider(data: CatalogData) {
  const candidates = Map.groupBy(data.models, (model) => model.provider)
  const logins = new Map(data.providers.map((provider) => [provider.id, provider]))
  const ids = new Set([...candidates.keys(), ...logins.keys()])
  return Array.from(ids, (id) => ({ id, login: logins.get(id), models: candidates.get(id) ?? [] }))
}

function Results({ ko, data }: { ko: boolean; data: CatalogData | undefined }) {
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState("all")
  const groups = useMemo(() => data && groupByProvider(data), [data])
  const count = useMemo(() => new Intl.NumberFormat(ko ? "ko-KR" : "en-US"), [ko])
  if (!groups?.length) return null

  const label = ko ? "제공자·모델 검색" : "Search providers and models"
  const query = search.trim().toLowerCase()
  const matches = (text: string) => text.toLowerCase().includes(query)
  const results = []
  let candidates = 0
  for (const group of groups) {
    const { id, login, models } = group
    if (
      (filter === "models" && !models.length) ||
      (filter === "saved" && !login?.authenticated) ||
      (filter === "missing" && login?.authenticated !== false) ||
      (filter === "unavailable" && login?.available !== false) ||
      (filter === "unknown" && login)
    )
      continue
    if (!query || matches(id) || (login && matches(login.name))) {
      results.push(group)
      candidates += models.length
    } else {
      const found = models.filter((model) => matches(model.name) || matches(`${id}/${model.id}`))
      if (found.length) results.push({ id, login, models: found })
      candidates += found.length
    }
  }

  return (
    <>
      <div className="flex flex-wrap gap-2">
        <input
          type="search"
          aria-label={label}
          placeholder={label}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="h-9 min-w-0 flex-[1_1_15rem] rounded-lg border border-(--muted) bg-(--input) px-2 placeholder:text-(--muted)"
        />
        <select
          aria-label={ko ? "상태 필터" : "Filter by status"}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          className="h-9 max-w-full rounded-lg border border-(--muted) bg-(--input) px-2"
        >
          <option value="all">{ko ? "모든 상태" : "All statuses"}</option>
          <option value="models">{ko ? "모델 후보 있음" : "With model candidates"}</option>
          <option value="saved">{ko ? "인증 정보 저장됨" : "Credentials saved"}</option>
          <option value="missing">{ko ? "인증 정보 미설정" : "No saved credentials"}</option>
          <option value="unknown">{ko ? "인증 정보 확인 불가" : "Credentials unknown"}</option>
          <option value="unavailable">{ko ? "로그인 불가" : "Login unavailable"}</option>
        </select>
      </div>
      <p role="status" className="text-[13px] text-(--muted)">
        {results.length
          ? ko
            ? `제공자 ${results.length}개 · 사용 가능한 모델 후보 ${candidates}개`
            : `Providers: ${results.length} · Available model candidates: ${candidates}`
          : ko
            ? "검색 조건에 맞는 항목이 없습니다."
            : "No matches for this search and filter."}
      </p>
      <ul className="max-h-[42dvh] overflow-auto divide-y divide-(--line) select-text">
        {results.map(({ id, login, models }) => (
          <li key={id} className="py-2">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <h3 className="font-semibold">
                <bdi>{login?.name ?? id}</bdi>
              </h3>
              {login && login.name !== id && <code className="text-(--muted)">{id}</code>}
            </div>
            <div className="flex flex-wrap gap-x-3 text-[13px] text-(--muted)">
              {login ? (
                <>
                  {login.available ? (
                    <span>{ko ? "로그인 가능" : "Login available"}</span>
                  ) : (
                    <span className="text-(--warning)">
                      {ko ? "로그인 불가 (사유 미제공)" : "Login unavailable (no reason provided)"}
                    </span>
                  )}
                  <span>
                    {login.authenticated
                      ? ko
                        ? "저장된 인증 정보 있음 (미검증)"
                        : "Saved credentials (unverified)"
                      : ko
                        ? "인증 정보 없음"
                        : "No saved credentials"}
                  </span>
                </>
              ) : (
                <span>
                  {ko
                    ? "로그인 목록에 없음 · 인증 정보 확인 불가"
                    : "Not listed for login · Credentials unknown"}
                </span>
              )}
              {!models.length && <span>{ko ? "모델 후보 없음" : "No model candidates"}</span>}
            </div>
            {models.map((model) => (
              <div key={model.id} className="mt-1 border-l-2 border-(--line) pl-3">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <bdi>{model.name}</bdi>
                  <code className="text-(--muted)">
                    {id}/{model.id}
                  </code>
                </div>
                <div className="flex flex-wrap gap-x-3 text-[13px] text-(--muted)">
                  <span>
                    {model.reasoning
                      ? ko
                        ? "추론 지원"
                        : "Reasoning supported"
                      : ko
                        ? "추론 미지원"
                        : "No reasoning support"}
                  </span>
                  {model.contextWindow && (
                    <span>
                      {ko ? "컨텍스트" : "Context"} {count.format(model.contextWindow)}
                    </span>
                  )}
                  {model.maxTokens && (
                    <span>
                      {ko ? "최대 출력" : "Max output"} {count.format(model.maxTokens)}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </li>
        ))}
      </ul>
    </>
  )
}

function failure(code: ErrorCode, ko: boolean) {
  switch (code) {
    case "notFound":
      return ko
        ? "OMP 설치본을 먼저 선택한 뒤 다시 시도하세요."
        : "Choose an OMP installation first, then retry."
    case "timeout":
      return ko
        ? "목록 조회 시간이 초과되었습니다. 다시 시도하세요."
        : "The catalog request timed out. Retry the request."
    case "busy":
      return ko
        ? "OMP가 사용 중입니다. 작업이 끝나면 다시 시도하세요."
        : "OMP is busy. Retry when the current task finishes."
    case "profile":
      return ko
        ? "OMP 프로필과 환경 설정을 확인하고 다시 조회하세요."
        : "Check the OMP profile and environment, then reload."
    case "unsupported":
      return ko
        ? "목록을 확인할 수 없습니다. OMP 설치본과 버전을 확인하세요."
        : "Could not verify the catalog. Check the OMP installation and version."
    default:
      return ko
        ? "목록을 가져오지 못했습니다. OMP 설정을 확인한 뒤 다시 시도하세요."
        : "Could not load the catalog. Check OMP settings and retry."
  }
}

export function Catalog({ ko }: { ko: boolean }) {
  const [state, setState] = useState<CatalogData | ErrorCode | "loading">()
  const data = typeof state === "object" ? state : undefined
  const pending = state === "loading"
  const error = typeof state === "string" && !pending ? state : undefined

  async function load() {
    setState("loading")
    const result = await window.desktop.runtime.catalog().catch(() => null)
    setState(result?.ok ? result.data : (result?.error.code ?? "disconnected"))
  }

  return (
    <div className="grid min-w-0 gap-2 text-sm wrap-anywhere break-keep">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2>
          {ko
            ? "현재 OMP 프로필 (읽기 전용, 확장 제외)"
            : "Current OMP profile (read-only, extensions excluded)"}
        </h2>
        <button type="button" className="border border-(--muted)" disabled={pending} onClick={load}>
          {pending
            ? ko
              ? "조회 중…"
              : "Loading…"
            : error
              ? ko
                ? "다시 시도"
                : "Retry"
              : data
                ? ko
                  ? "새로고침"
                  : "Refresh"
                : ko
                  ? "목록 조회"
                  : "Load catalog"}
        </button>
      </div>
      <p className="text-[13px] text-(--muted)">
        {ko
          ? "모델 후보와 인증 정보 저장 여부를 표시합니다. 인증 유효성이나 연결은 검사하지 않습니다."
          : "This lists model candidates and the presence of saved credentials. It does not verify credentials or test connections."}
      </p>
      {error && (
        <div role="alert" className="text-(--error)">
          {failure(error, ko)}
        </div>
      )}
      {data && (
        <>
          {!data.models.length && (
            <p>{ko ? "사용 가능한 모델 후보가 없습니다." : "No available model candidates."}</p>
          )}
          {!data.providers.length && (
            <p>{ko ? "로그인 제공자가 없습니다." : "No login providers."}</p>
          )}
        </>
      )}
      <Results ko={ko} data={data} />
    </div>
  )
}
