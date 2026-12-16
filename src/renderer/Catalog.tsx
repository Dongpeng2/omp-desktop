import { useId, useMemo, useState } from "react"
import type { Catalog as CatalogData, Model, Provider, RecordedRoles } from "../shared/catalog"
import type { SessionKey } from "../shared/chat"
import type { ErrorCode } from "../shared/ipc"
import { restoreFocus } from "./SettingsDialog"
import "./catalog.css"

function groupByProvider(data: CatalogData) {
  const candidates = Map.groupBy(data.models, (model) => model.provider)
  const logins = new Map(data.providers.map((provider) => [provider.id, provider]))
  const ids = new Set([...candidates.keys(), ...logins.keys()])
  return Array.from(ids, (id) => ({ id, login: logins.get(id), models: candidates.get(id) ?? [] }))
}

function LoginState({ ko, login }: { ko: boolean; login: Provider | undefined }) {
  if (!login) {
    return (
      <span className="col-span-2 hint">
        {ko
          ? "로그인 목록에 없음 · 인증 상태 보고 없음"
          : "Not in login list · Auth status not reported"}
      </span>
    )
  }

  return (
    <div className="catalog-state hint">
      {login.available ? (
        <span>
          <span className="@min-[520px]:sr-only">{ko ? "로그인 " : "Login "}</span>
          {ko ? "제공" : "offered"}
        </span>
      ) : (
        <span className="text-(--warning)">
          {ko ? "로그인 불가 (사유 미제공)" : "Login unavailable (no reason provided)"}
        </span>
      )}
      {login.authenticated ? (
        <span>
          <span className="@min-[520px]:sr-only">{ko ? "인증 출처 " : "Auth source "}</span>
          {ko ? "있음 (미검증)" : "reported (unverified)"}
        </span>
      ) : (
        <span>
          {ko ? (
            <>
              <span className="@min-[520px]:sr-only">보고된 인증 출처 </span>없음
            </>
          ) : (
            "No auth source reported"
          )}
        </span>
      )}
    </div>
  )
}

const inputNames = {
  text: ["텍스트", "Text"],
  image: ["이미지", "Image"],
  audio: ["오디오", "Audio"],
} as const
function roleName(name: string) {
  return name[0]?.toUpperCase() + name.slice(1)
}
function assignments(layer: RecordedRoles["global"], model: Model, ko: boolean) {
  const matches: string[] = []
  const uncertain: string[] = []
  for (const name of roles) {
    const value = layer[name]
    if (value === "unknown" || value === "unavailable") uncertain.push(roleName(name))
    else if (
      typeof value === "object" &&
      value.provider === model.provider &&
      value.id === model.id
    )
      matches.push(roleName(name))
  }
  const chosen = matches.join(", ")
  if (!uncertain.length) return chosen || (ko ? "직접 지정 없음" : "No direct assignment")
  const check = (ko ? "확인 불가: " : "Unknown: ") + uncertain.join(", ")
  return chosen ? chosen + " · " + check : check
}

type RoleState = RecordedRoles | ErrorCode | "loading" | undefined
function ModelRow({
  ko,
  model,
  count,
  recorded,
}: {
  ko: boolean
  model: Model
  count: Intl.NumberFormat
  recorded: RoleState
}) {
  const [open, setOpen] = useState(false)
  const missing = ko ? "미보고" : "Not reported"
  return (
    <li>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer py-1">
          <bdi>{model.name}</bdi>{" "}
          <code className="text-(--muted)" dir="auto">
            {model.provider}/{model.id}
          </code>
        </summary>
        {open && (
          <div className="grid gap-1 pl-4 hint pb-1">
            <div className="flex flex-wrap justify-between gap-x-2">
              <span>{ko ? "OMP 보고값" : "Reported by OMP"}</span>
              <span>
                {ko ? "입력: " : "Input: "}
                {model.input?.map((type) => inputNames[type][ko ? 0 : 1]).join(", ") || missing}
              </span>
            </div>
            <div className="catalog-specs">
              <span>
                {model.reasoning
                  ? ko
                    ? "추론 지원"
                    : "Reasoning supported"
                  : ko
                    ? "추론 미지원"
                    : "No reasoning support"}
              </span>
              <span>
                {ko ? "컨텍스트" : "Context"}{" "}
                {model.contextWindow ? count.format(model.contextWindow) : missing}
              </span>
              <span>
                {ko ? "최대 출력" : "Max output"}{" "}
                {model.maxTokens ? count.format(model.maxTokens) : missing}
              </span>
            </div>
            {typeof recorded === "object" ? (
              <>
                <span>
                  {ko ? "전역: " : "Global: "}
                  {assignments(recorded.global, model, ko)}
                </span>
                <span>
                  {ko ? "프로젝트: " : "Project: "}
                  {assignments(recorded.project, model, ko)}
                </span>
              </>
            ) : (
              <span>
                {recorded === undefined
                  ? ko
                    ? "역할 미조회"
                    : "Roles not checked"
                  : recorded === "loading"
                    ? ko
                      ? "역할 확인 중…"
                      : "Checking roles…"
                    : ko
                      ? "역할 확인 불가"
                      : "Roles unavailable"}
              </span>
            )}
          </div>
        )}
      </details>
    </li>
  )
}

function Results({
  ko,
  data,
  recorded,
}: {
  ko: boolean
  data: CatalogData | undefined
  recorded: RoleState
}) {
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
    <div className="catalog-results mt-3 tabular-nums">
      <div className="sticky top-0 z-10 bg-(--bg) pt-2">
        <div className="actions">
          <input
            type="search"
            aria-label={label}
            placeholder={label}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="min-w-0 flex-[1_1_13rem]"
          />
          <select
            aria-label={ko ? "상태 필터" : "Filter by status"}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="max-w-full"
          >
            <option value="all">{ko ? "모든 상태" : "All statuses"}</option>
            <option value="models">{ko ? "모델 후보 있음" : "With model candidates"}</option>
            <option value="saved">{ko ? "인증 출처 있음" : "Auth source reported"}</option>
            <option value="missing">
              {ko ? "보고된 인증 출처 없음" : "No auth source reported"}
            </option>
            <option value="unknown">
              {ko ? "인증 상태 보고 없음" : "Auth status not reported"}
            </option>
            <option value="unavailable">{ko ? "로그인 불가" : "Login unavailable"}</option>
          </select>
        </div>
        <div role="status" className="hint mt-3">
          {results.length ? (
            <div className="catalog-row border-b border-(--line) pb-2">
              <span>
                {ko
                  ? `제공자 ${count.format(results.length)}개`
                  : `Providers: ${count.format(results.length)}`}
              </span>
              <span className="catalog-column" aria-hidden="true">
                {ko ? "로그인" : "Login"}
              </span>
              <span className="catalog-column" aria-hidden="true">
                {ko ? "인증 출처 보고" : "Auth source"}
              </span>
              <span className="catalog-total">
                {ko
                  ? `모델 후보 ${count.format(candidates)}개`
                  : `Models: ${count.format(candidates)}`}
              </span>
            </div>
          ) : ko ? (
            "검색 조건에 맞는 항목이 없습니다."
          ) : (
            "No matches for this search and filter."
          )}
        </div>
      </div>
      {results.length > 0 && (
        <ul className="divide-y divide-(--line) select-text">
          {results.map(({ id, login, models }) => (
            <li key={id} className="py-3">
              <div className="catalog-row">
                <div>
                  <h3 className="font-semibold">
                    <bdi>{login?.name ?? id}</bdi>
                  </h3>
                  {login && login.name !== id && (
                    <code className="text-(--muted)" dir="auto">
                      {id}
                    </code>
                  )}
                </div>
                <LoginState ko={ko} login={login} />
                <span className="catalog-total hint">
                  <span className="sr-only">{ko ? "모델 후보 " : "Model candidates: "}</span>
                  {models.length ? count.format(models.length) : ko ? "없음" : "None"}
                </span>
              </div>
              {models.length > 0 && (
                <ul
                  aria-label={ko ? `${id} 모델 후보` : `Model candidates for ${id}`}
                  className="mt-1 grid gap-1 border-l-2 border-(--line) pl-3"
                >
                  {models.map((model) => (
                    <ModelRow
                      key={model.id}
                      ko={ko}
                      model={model}
                      count={count}
                      recorded={recorded}
                    />
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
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

const roles = ["default", "smol", "slow", "plan", "advisor"] as const
function roleValue(role: RecordedRoles["global"]["default"], ko: boolean) {
  if (role === "unset") return ko ? "미지정" : "Unset"
  if (role === "unknown") return ko ? "확인 필요" : "Check setting"
  if (role === "unavailable") return ko ? "사용 불가" : "Unavailable"
  return `${role.provider}/${role.id}${role.thinking ? `:${role.thinking}` : ""}`
}
function RecordedSettings({
  ko,
  state,
  load,
}: {
  ko: boolean
  state: RoleState
  load: () => void
}) {
  const expected = useId()
  const guidance = useId()
  const unavailable =
    typeof state === "object" &&
    roles.some(
      (role) => state.global[role] === "unavailable" || state.project[role] === "unavailable",
    )
  const pending = state === "loading"
  return (
    <section className="mt-4 grid min-w-0 gap-2 border-t border-(--line) pt-4">
      <div className="actions justify-between">
        <h2>{ko ? "모델 역할" : "Model roles"}</h2>
        <button
          type="button"
          className="secondary"
          ref={state && !pending ? restoreFocus : undefined}
          disabled={pending}
          onClick={load}
        >
          {pending ? (ko ? "조회 중…" : "Loading…") : ko ? "역할 설정 확인" : "Check role settings"}
        </button>
      </div>
      {typeof state === "object" ? (
        <>
          <p className="hint">
            <span id={expected}>{ko ? "기록 기준 예상" : "Expected from settings"}</span>
            {ko
              ? "은 굵게 표시합니다. 현재 대화 모델과 다를 수 있습니다."
              : " is in bold. The model in this chat may differ."}
          </p>
          <table
            className="recorded-roles select-text"
            aria-label={ko ? "기록된 설정" : "Recorded settings"}
            aria-describedby={unavailable ? guidance : undefined}
          >
            <thead>
              <tr>
                <th scope="col">{ko ? "역할" : "Role"}</th>
                <th scope="col">{ko ? "전역" : "Global"}</th>
                <th scope="col">{ko ? "프로젝트" : "Project"}</th>
              </tr>
            </thead>
            <tbody>
              {roles.map((name) => {
                const global = state.global[name]
                const project = state.project[name]
                const preferProject = global !== "unknown" && typeof project === "object"
                return (
                  <tr key={name}>
                    <th scope="row">{roleName(name)}</th>
                    <td
                      aria-describedby={
                        project === "unset" && typeof global === "object" ? expected : undefined
                      }
                    >
                      {roleValue(global, ko)}
                      {preferProject && global !== "unset" && (
                        <div className="hint">
                          {ko ? "프로젝트 값 우선" : "Overridden by project"}
                        </div>
                      )}
                    </td>
                    <td aria-describedby={preferProject ? expected : undefined}>
                      {roleValue(project, ko)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {unavailable && (
            <p className="hint" id={guidance}>
              {ko
                ? "사용 불가: 이 연결의 모델 목록에 없습니다. OMP에서 같은 범위의 역할에 다른 후보를 지정한 뒤 다시 연결해 확인하세요. 대화 모델을 바꿔도 역할은 유지됩니다."
                : "Unavailable: not listed for this connection. In OMP, choose another model for the same role and scope. Reconnect and check roles again. Changing the chat model does not change roles."}
            </p>
          )}
          <p className="hint">
            {ko
              ? "연결 정책: 계획 모드 자동 시작 안 함 · Advisor 꺼짐"
              : "Connection policy: Plan auto-start off · Advisor off"}
          </p>
        </>
      ) : pending ? (
        <p role="status" className="hint">
          {ko ? "역할 설정 확인 중…" : "Checking role settings…"}
        </p>
      ) : state ? (
        <p role="alert" className="feedback">
          {state === "unsupported"
            ? ko
              ? "이 설정 형식은 구분해 표시할 수 없습니다."
              : "This configuration cannot be displayed separately."
            : ko
              ? "역할 설정을 확인할 수 없습니다. 세션을 다시 연결하세요."
              : "Could not read model roles. Reconnect the session."}
        </p>
      ) : null}
    </section>
  )
}

type CatalogProps = { ko: boolean; session?: SessionKey }
export function Catalog(props: CatalogProps) {
  return <CatalogView key={props.session?.generation} {...props} />
}
function CatalogView({ ko, session }: CatalogProps) {
  const [recorded, setRecorded] = useState<RoleState>()
  async function loadRoles(key: SessionKey) {
    setRecorded("loading")
    const result = await window.desktop.runtime.recordedRoles(key).catch(() => null)
    setRecorded(result?.ok ? result.data : (result?.error.code ?? "disconnected"))
  }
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
    <div className="min-w-0 wrap-anywhere break-keep">
      <div className="actions justify-between">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h2>{ko ? "현재 OMP 프로필" : "Current OMP profile"}</h2>
          <span className="hint">
            {ko ? "읽기 전용 · 확장 제외" : "Read-only · Extensions excluded"}
          </span>
        </div>
        <button
          type="button"
          className={data ? "secondary" : "primary"}
          ref={data || error ? restoreFocus : undefined}
          disabled={pending}
          onClick={load}
        >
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
      <p className="hint mt-1">
        {data?.providers.length
          ? ko
            ? "이 버전의 OMP는 인증 방식을 보고하지 않습니다. "
            : "Sign-in method: not reported by this OMP version. "
          : null}
        {ko ? "인증 유효성이나 연결은 검사하지 않습니다." : "No credential or connection checks."}
      </p>
      {session && <RecordedSettings ko={ko} state={recorded} load={() => loadRoles(session)} />}
      {pending && (
        <p role="status" className="feedback mt-4">
          {ko
            ? "OMP에서 제공자와 모델 후보를 읽고 있습니다."
            : "Loading providers and model candidates from OMP…"}
        </p>
      )}
      {error && (
        <p role="alert" className="feedback mt-4 select-text">
          {failure(error, ko)}
        </p>
      )}
      {data && (!data.models.length || !data.providers.length) && (
        <div role="status" className="feedback mt-4">
          {!data.models.length && (
            <p>{ko ? "사용 가능한 모델 후보가 없습니다." : "No available model candidates."}</p>
          )}
          {!data.providers.length && (
            <p>{ko ? "로그인 제공자가 없습니다." : "No login providers."}</p>
          )}
        </div>
      )}
      <Results ko={ko} data={data} recorded={recorded} />
    </div>
  )
}
