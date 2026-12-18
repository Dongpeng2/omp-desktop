import { useEffect, useRef, useState } from "react"
import type { AgentDefinitionBody, AgentSummary } from "../shared/agent-definitions"
import type { ErrorCode } from "../shared/ipc"
import { AgentChanges, type DraftSource } from "./AgentChanges"

function problem(code: ErrorCode, ko: boolean) {
  switch (code) {
    case "denied":
      return ko
        ? "읽기 권한이 없습니다. 폴더 신뢰와 접근 권한을 확인하세요."
        : "Check folder trust and read permissions."
    case "unsupported":
      return ko
        ? "확인할 수 없는 설정이나 파일이 있습니다. OMP 프로필과 정의 폴더를 확인하세요."
        : "Some files or settings are unsupported. Check your OMP profile and definition folders."
    case "stale":
    case "conflict":
      return ko
        ? "확인하는 동안 파일이나 연결이 바뀌었습니다. 다시 확인하세요."
        : "Files or the connection changed. Check the definitions again."
    case "busy":
      return ko
        ? "다른 작업이 끝난 뒤 다시 확인하세요."
        : "Wait for the current operation to finish, then try again."
    case "disconnected":
      return ko ? "OMP를 다시 연결한 뒤 확인하세요." : "Reconnect to OMP and try again."
    default:
      return ko
        ? "정의를 읽지 못했습니다. 파일을 확인하고 다시 시도하세요."
        : "Could not read definitions. Check the files and try again."
  }
}

function status(value: AgentSummary["status"], ko: boolean) {
  switch (value) {
    case "listed":
      return null
    case "shadows":
      return ko
        ? "같은 이름의 사용자 정의보다 우선할 수 있습니다."
        : "May take precedence over the user definition with this name."
    case "shadowed":
      return ko
        ? "같은 이름의 프로젝트 정의가 우선할 수 있습니다."
        : "The project definition with this name may take precedence."
    case "duplicate":
      return ko
        ? "이 범위에 같은 이름이 여러 개 있습니다."
        : "More than one definition in this scope uses this name."
    case "uncertain":
      return ko ? "다른 정의와의 우선순위를 확인할 수 없습니다." : "Could not determine precedence."
    case "malformed":
      return ko
        ? "정의 형식이 잘못되어 다른 정의가 사용될 수 있습니다."
        : "Invalid definition. OMP may use another definition instead."
    case "unsupported":
      return ko ? "지원하지 않는 정의 형식입니다." : "Unsupported definition format."
  }
}

function revealBody(element: HTMLElement | null) {
  element?.scrollIntoView({ block: "nearest" })
}

export function AgentDefinitions({
  ko,
  connected,
  trusted,
}: {
  ko: boolean
  connected: boolean
  trusted: boolean
}) {
  const [result, setResult] = useState<AgentSummary[] | ErrorCode | "loading">()
  const [body, setBody] = useState<{
    id: string
    text?: string
    data?: AgentDefinitionBody
    impact?: boolean | "loading"
  }>()
  const [proposal, setProposal] = useState<DraftSource>()
  const request = useRef(0)
  const scan = useRef<HTMLButtonElement>(null)
  const opening = body !== undefined && body.text === undefined
  const busy = result === "loading"
  const rows = Array.isArray(result) ? result : undefined
  const error = typeof result === "string" && result !== "loading" ? result : undefined
  useEffect(() => {
    return () => {
      request.current++
      void window.desktop.runtime.closeAgentDefinitions({}).catch(() => null)
    }
  }, [])
  async function check() {
    const token = ++request.current
    setBody(undefined)
    setResult("loading")
    const reply = await window.desktop.runtime.agentDefinitions({}).catch(() => null)
    if (token === request.current)
      setResult(reply?.ok ? reply.data : (reply?.error.code ?? "disconnected"))
  }
  async function impact(id: string) {
    if (!body || body.id !== id || proposal || body.impact === "loading") return
    const token = ++request.current
    setBody({ ...body, impact: "loading" })
    const reply = await window.desktop.runtime
      .previewAgentDefinitionDelete({ id })
      .catch(() => null)
    if (token !== request.current) return
    if (reply?.ok || reply?.error.code === "cancelled") {
      setBody({ ...body, impact: reply.ok ? reply.data.userSameName : undefined })
      return
    }
    setBody(undefined)
    setResult(reply?.error.code ?? "disconnected")
    scan.current?.focus()
  }
  async function show(id: string) {
    const token = ++request.current
    setBody({ id })
    const reply = await window.desktop.runtime.agentDefinitionBody({ id }).catch(() => null)
    if (token !== request.current) return
    if (reply?.ok) {
      const text = reply.data.body.replace(
        /\r(?!\n)|[[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}⟦⟧]--[\r\n\t]]/gv,
        (value) => "⟦U+" + value.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0") + "⟧",
      )
      setBody({ id, text, data: reply.data })
      return
    }
    setBody(undefined)
    if (reply?.error.code === "cancelled") return
    setResult(reply?.error.code ?? "disconnected")
    scan.current?.focus()
  }
  return (
    <div className="min-w-0 wrap-anywhere break-keep">
      <div className="actions justify-between">
        <h2>{ko ? "프로젝트와 사용자 프로필" : "Project and user profile"}</h2>
        <button
          type="button"
          ref={scan}
          className={rows ? "secondary" : "primary"}
          disabled={!trusted || !connected}
          aria-disabled={busy || undefined}
          onClick={busy ? undefined : check}
        >
          {busy
            ? ko
              ? "확인 중…"
              : "Checking…"
            : error
              ? ko
                ? "다시 시도"
                : "Retry"
              : rows
                ? ko
                  ? "새로고침"
                  : "Refresh"
                : ko
                  ? "에이전트 정의 확인"
                  : "Check agent definitions"}
        </button>
      </div>
      <p className="hint mt-1">
        {!trusted
          ? ko
            ? "신뢰한 폴더를 열고 OMP에 연결하세요."
            : "Open a trusted folder and connect to OMP."
          : !connected
            ? ko
              ? "OMP 준비에서 설치본을 연결하세요."
              : "Connect an installation in Set up OMP."
            : ko
              ? "확인하는 동안 정의 파일에 쓰기가 최대 5초간 제한될 수 있습니다."
              : "Writing to definition files may be blocked for up to 5 seconds while checking."}
      </p>
      {busy && (
        <p role="status" className="feedback mt-4">
          {ko ? "두 범위의 정의를 확인하고 있습니다." : "Checking definitions in both locations…"}
        </p>
      )}
      {error && (
        <p role="alert" className="feedback mt-4">
          {problem(error, ko)}
        </p>
      )}
      {rows && (
        <>
          <p className="hint mt-3" role="status">
            {ko
              ? "Desktop에서 확인한 시점의 목록입니다. OMP의 실제 선택·권한·적용 결과와 다를 수 있습니다."
              : "Snapshot read by Desktop. OMP may select or apply different definitions and permissions."}
          </p>
          {(["project", "user"] as const).map((scope) => {
            const items = rows.filter((row) => row.scope === scope)
            const title =
              scope === "project" ? (ko ? "프로젝트" : "Project") : ko ? "사용자" : "User"
            return (
              <section
                key={scope}
                className="mt-4 border-t border-(--line) pt-4"
                aria-label={title}
              >
                <h2>{title}</h2>
                {!items.length ? (
                  <p className="hint mt-1">{ko ? "정의가 없습니다." : "No definitions."}</p>
                ) : (
                  <ul className="select-text divide-y divide-(--line)">
                    {items.map((item) => {
                      const note = status(item.status, ko)
                      const readable =
                        item.status === "listed" ||
                        item.status === "shadows" ||
                        item.status === "shadowed"
                      const selected = body?.id === item.id
                      const expanded = selected && !opening
                      const action = expanded
                        ? ko
                          ? "본문 숨기기"
                          : "Hide text"
                        : opening && selected
                          ? ko
                            ? "확인 중…"
                            : "Checking…"
                          : ko
                            ? "본문 보기"
                            : "View text"
                      return (
                        <li key={item.id} className="py-2">
                          {"name" in item && (
                            <>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                <strong>
                                  <bdi>{item.name}</bdi>
                                </strong>
                                {item.declaresEmptyTools && (
                                  <span className="hint">
                                    {ko ? "도구 목록 비어 있음" : "Empty tool list"}
                                  </span>
                                )}
                                {readable && (
                                  <button
                                    type="button"
                                    className="secondary ml-auto"
                                    aria-label={`${action} · ${title} · ${item.name}`}
                                    aria-expanded={expanded}
                                    aria-disabled={opening || undefined}
                                    onClick={
                                      opening
                                        ? undefined
                                        : expanded
                                          ? () => {
                                              request.current++
                                              setBody(undefined)
                                            }
                                          : () => show(item.id)
                                    }
                                  >
                                    {action}
                                  </button>
                                )}
                              </div>
                              <p dir="auto">{item.description}</p>
                            </>
                          )}
                          {note && (
                            <p
                              className={
                                item.status === "shadows" || item.status === "shadowed"
                                  ? "hint"
                                  : "text-(--warning)"
                              }
                            >
                              {note}
                            </p>
                          )}
                          {expanded && "name" in item && (
                            <section
                              ref={revealBody}
                              aria-label={`${ko ? "본문" : "Text"} · ${title} · ${item.name}`}
                              // biome-ignore lint/a11y/noNoninteractiveTabindex: 긴 본문을 키보드로 스크롤한다.
                              tabIndex={0}
                              className="mt-2 max-h-40 overflow-auto bg-(--input) p-2 whitespace-pre-wrap"
                              dir="auto"
                            >
                              {body.text || (ko ? "본문이 없습니다." : "No text.")}
                            </section>
                          )}
                          {expanded &&
                            "name" in item &&
                            body.data &&
                            (body.data.editableBody || body.data.editableDescription) && (
                              <button
                                type="button"
                                className="secondary mt-2 mr-2"
                                disabled={body.impact === "loading"}
                                onClick={() => {
                                  setBody({ ...body, impact: undefined })
                                  if (body.data)
                                    setProposal({
                                      id: item.id,
                                      name: item.name,
                                      scope: item.scope,
                                      description: item.description,
                                      ...body.data,
                                    })
                                }}
                              >
                                {ko ? "수정안 작성" : "Draft changes"}
                              </button>
                            )}
                          {expanded &&
                            "name" in item &&
                            scope === "project" &&
                            item.declaresEmptyTools && (
                              <>
                                <button
                                  type="button"
                                  className="secondary mt-2"
                                  aria-disabled={
                                    body.impact === "loading" || !!proposal || undefined
                                  }
                                  onClick={() => impact(item.id)}
                                >
                                  {ko ? "삭제 시 영향 확인" : "Preview removal"}
                                </button>
                                {body.impact !== undefined && (
                                  <p ref={revealBody} className="hint mt-2" role="status">
                                    {body.impact === "loading" ? (
                                      ko ? (
                                        "확인 중…"
                                      ) : (
                                        "Checking…"
                                      )
                                    ) : (
                                      <>
                                        {body.impact
                                          ? ko
                                            ? "삭제해도 사용자 폴더에 같은 이름의 정의가 남습니다."
                                            : "A user definition with this name would remain."
                                          : ko
                                            ? "삭제하면 확인한 두 폴더에 같은 이름의 정의가 남지 않습니다."
                                            : "Neither checked folder would have a definition with this name."}
                                        {ko
                                          ? " 저장하거나 삭제하지 않았습니다. OMP의 실제 선택은 다를 수 있습니다."
                                          : " Nothing was saved or deleted. OMP may select differently."}
                                      </>
                                    )}
                                  </p>
                                )}
                              </>
                            )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </section>
            )
          })}
        </>
      )}
      {proposal && (
        <AgentChanges
          ko={ko}
          source={proposal}
          onClose={(failure) => {
            setProposal(undefined)
            if (failure) {
              request.current++
              setBody(undefined)
              setResult(failure)
              requestAnimationFrame(() => scan.current?.focus())
            }
          }}
        />
      )}
    </div>
  )
}
