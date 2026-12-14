import { useEffect, useEffectEvent, useState } from "react"
import Markdown, { type Components } from "react-markdown"
import type { ErrorCode } from "../shared/ipc"
import type { Offer, RuntimeStatus } from "../shared/runtime-api"
import type { OmpUpdate } from "../shared/updates"

const recovery: Record<ErrorCode, [string, string]> = {
  profile: [
    "OMP 프로필을 확인할 수 없습니다. 설정 파일, 동적 값·환경 변수와 .env 사용 여부를 확인한 뒤 다시 연결하세요.",
    "Cannot verify the OMP profile. Check configuration files, dynamic values, environment variables and .env files, then reconnect.",
  ],
  unsupported: [
    "서명·제품·버전 또는 RPC-UI 호환성을 확인하지 못했습니다. 공식 서명된 OMP를 선택하세요.",
    "Could not verify the signature, product, version or RPC-UI compatibility. Choose an officially signed copy of OMP.",
  ],
  denied: [
    "파일 접근 권한을 확인하거나 관리형 설치를 선택하세요.",
    "Check file permissions or choose a managed installation.",
  ],
  invalid: [
    "잘못된 요청입니다. 설치본을 다시 검색하세요.",
    "Invalid request. Scan for installations again.",
  ],
  notFound: [
    "설치본 또는 배포 파일을 찾지 못했습니다. 다시 검색하세요.",
    "Installation or release not found. Scan again.",
  ],
  conflict: [
    "대상이 변경되었습니다. 다시 검색하고 대상을 확인하세요.",
    "Target changed. Scan again and check the target.",
  ],
  stale: [
    "확인한 정보가 만료되었습니다. 다시 검색하고 버전을 확인하세요.",
    "Details expired. Scan again and check the version.",
  ],
  busy: [
    "사용 중입니다. 실행 중인 작업과 대기 중인 요청이 끝나면 다시 시도하세요.",
    "In use. Retry when active tasks and pending requests finish.",
  ],
  disconnected: [
    "연결이 끊겼습니다. OMP 인증·모델·제공자 설정을 확인한 뒤 다시 시도하세요. 문제가 계속되면 진단 센터를 확인하세요.",
    "Connection lost. Check OMP authentication, model and provider settings, then retry. If this continues, check Diagnostics.",
  ],
  timeout: [
    "응답 시간이 초과되었습니다. 연결 상태를 확인한 뒤 다시 시도하세요.",
    "Timed out. Check your connection and retry.",
  ],
  io: [
    "네트워크와 파일 접근 권한을 확인한 뒤 다시 시도하세요.",
    "Check your network and file permissions, then retry.",
  ],
  cancelled: ["취소했습니다.", "Cancelled."],
}

function focus(node: HTMLElement | null) {
  node?.focus()
}

const noteComponents: Components = {
  a: ({ children }) => <>{children}</>,
  img: ({ alt }) => <>{alt}</>,
  h1: "h4",
  h2: "h4",
  h3: "h5",
  h4: "h5",
  h5: "h5",
  h6: "h5",
}

export function ReleaseNotes({ notes, ko }: { notes: string; ko: boolean }) {
  const [view, setView] = useState<"summary" | "all" | "source">("summary")
  const limit = 240
  const long = notes.length > limit
  const summary = long && view === "summary"
  // 링크 문법이 잘리지 않도록 완전한 줄만 미리 본다. 한 줄이 긴 경우도 제한한다.
  let end = summary ? notes.indexOf("\n", limit) : -1
  if (summary && (end < 0 ? notes.length : end) > limit * 2) {
    end = Math.max(0, notes.lastIndexOf("\n", limit))
  }
  return (
    <div className="grid min-w-0 gap-1">
      <div className="actions justify-between">
        <h3 className="font-semibold">{ko ? "변경 사항" : "Release notes"}</h3>
        {notes && (
          <div className="actions">
            {long && (
              <button
                type="button"
                aria-expanded={view !== "summary"}
                onClick={() => setView(view === "summary" ? "all" : "summary")}
              >
                {view === "summary" ? (ko ? "전체 보기" : "Show all") : ko ? "접기" : "Show less"}
              </button>
            )}
            <button type="button" onClick={() => setView(view === "source" ? "all" : "source")}>
              {view === "source"
                ? ko
                  ? "읽기 보기"
                  : "Formatted view"
                : ko
                  ? "원문 보기"
                  : "View source"}
            </button>
          </div>
        )}
      </div>
      {!notes ? (
        <p className="hint">
          {ko ? "공개된 변경 사항이 없습니다." : "No release notes available."}
        </p>
      ) : end === 0 ? (
        <p className="hint">
          {ko
            ? "긴 변경 사항은 전체 보기에서 읽을 수 있습니다."
            : "Select Show all to read the full release notes."}
        </p>
      ) : view === "source" ? (
        <pre className="hint select-text whitespace-pre-wrap">{notes}</pre>
      ) : (
        <div
          className="hint grid select-text gap-1 [&_h4]:font-semibold [&_h5]:font-medium [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:whitespace-pre-wrap [&_ul]:list-disc [&_ul]:pl-5"
          data-summary={summary}
        >
          <Markdown skipHtml components={noteComponents}>
            {end >= 0 ? `${notes.slice(0, end)}…` : notes}
          </Markdown>
        </div>
      )}
    </div>
  )
}

export function CheckedAt({ time, ko }: { time: number; ko: boolean }) {
  const date = new Date(time)
  return (
    <time dateTime={date.toISOString()}>
      {date.toLocaleString(ko ? "ko-KR" : "en-US", { dateStyle: "short", timeStyle: "short" })}
    </time>
  )
}

function OmpCheck({ updates, ko }: { updates: OmpUpdate; ko: boolean }) {
  const messages = {
    checking: ko ? "확인 중…" : "Checking…",
    current: ko ? "새 버전이 없습니다." : "No newer version available.",
    available: updates.offer
      ? ko
        ? `OMP ${updates.offer.version} 사용 가능`
        : `OMP ${updates.offer.version} available`
      : ko
        ? "새 버전이 있습니다."
        : "Update available.",
    failed: ko
      ? "확인 실패. 네트워크를 확인한 뒤 다시 시도하세요."
      : "Check failed. Check your connection and retry.",
    unselected: ko ? "설치본 연결 후 시작합니다." : "Starts after you connect an installation.",
  }
  return (
    <p className={updates.state === "failed" ? "text-(--warning)" : "hint"} role="status">
      {ko ? "30분마다 자동 확인" : "Automatic checks every 30 minutes"} · {messages[updates.state]}
      {updates.checkedAt !== undefined && (
        <>
          {" "}
          · <CheckedAt time={updates.checkedAt} ko={ko} />
        </>
      )}
    </p>
  )
}

type RuntimeReply = Promise<
  { ok: true; data: Offer | RuntimeStatus } | { ok: false; error: { code: ErrorCode } }
>
// 같은 알림을 검토하는 동안 화면이 다시 열려도 진행 중인 조회만 공유한다.
let opening: { id: string; request: RuntimeReply } | undefined

export function RuntimeSetup({
  ko,
  status,
  updates,
  noticeId,
  onStatus,
}: {
  ko: boolean
  status: RuntimeStatus
  updates?: OmpUpdate
  noticeId?: string
  onStatus: (status: RuntimeStatus) => void
}) {
  const { state, current } = status
  const api = window.desktop.runtime
  const steps = {
    inspect: ko ? "다시 검색" : "Scan again",
    select: ko ? "연결 확인" : "Check connection",
    managed: ko ? "관리형 설치 확인" : "Check managed installation",
    install: ko ? "설치" : "Install",
    update: ko ? "업데이트 확인" : "Check for updates",
    upgrade: ko ? "업데이트" : "Update",
  }
  type Step = keyof typeof steps
  const [progress, setProgress] = useState<{
    step: Step
    code?: ErrorCode
    target?: Pick<Offer, "version" | "path">
  }>()
  const [preview, setPreview] = useState<{
    offer: Offer
    current: RuntimeStatus["current"]
    noUpdate: boolean
  }>()
  const offer = preview?.current === current ? preview?.offer : undefined
  const updating = offer?.target === "update"
  const replacing = updating && current?.source === "existing"
  const action = updating ? "upgrade" : "install"
  const reviewing = !!offer && !preview?.noUpdate
  const pending = state === "checking" || (progress && !progress.code)
  const failed = progress?.code && progress.code !== "cancelled"
  const cancelled = progress?.code === "cancelled" && progress.step
  const connectionError = state === "profile" || state === "failed" || state === "incompatible"
  const verification = ko
    ? "다음 창에서 승인하면 OMP를 다운로드하고 서명, 무결성, RPC-UI 연결을 검사합니다."
    : "After you confirm, Desktop downloads OMP and checks the signature, integrity and RPC-UI connection."
  const source = {
    existing: ko ? "기존 설치본" : "Existing installation",
    managed: ko ? "관리형 설치본" : "Managed installation",
  }

  async function run(step: Step, request: RuntimeReply, signal?: AbortSignal) {
    const target = step === "install" || step === "upgrade" ? offer : undefined
    setProgress({ step, target })
    setPreview(undefined)
    const result = await request.catch(() => null)
    if (signal?.aborted) return
    if (!result?.ok) {
      setProgress({ step, target, code: result?.error.code ?? "disconnected" })
      return
    }
    setProgress(undefined)
    if ("releaseId" in result.data) {
      const { target, path, version } = result.data
      const update = target === "update"
      const noUpdate =
        update && !!current && version.localeCompare(current.version, "en", { numeric: true }) <= 0
      const replace = update && current?.source === "existing"
      const samePath = current?.path === path
      if (step !== target || (update && !current) || (!noUpdate && samePath !== replace)) {
        setProgress({ step, code: "conflict" })
        return
      }
      setPreview({ offer: result.data, current, noUpdate })
    } else onStatus(result.data)
  }

  const review = useEffectEvent((id: string, signal: AbortSignal) => {
    if (opening?.id !== id) {
      const request = api.check({ target: "update", noticeId: id }).finally(() => {
        if (opening?.request === request) opening = undefined
      })
      opening = { id, request }
    }
    void run("update", opening.request, signal)
  })
  const inspecting = state === "checking"
  useEffect(() => {
    if (!noticeId || inspecting) return
    const controller = new AbortController()
    review(noticeId, controller.signal)
    return () => controller.abort()
  }, [noticeId, inspecting])

  function connect(candidateId: string) {
    return (
      <button
        type="button"
        disabled={pending}
        aria-describedby={candidateId}
        className="secondary"
        onClick={() => run("select", api.select({ candidateId }))}
      >
        {steps.select}
      </button>
    )
  }

  const states = {
    checking: ko ? "설치본을 찾고 있습니다." : "Looking for installations…",
    missing: ko ? "설치본을 찾지 못했습니다." : "No installation found.",
    failed: ko
      ? "연결을 확인하지 못했습니다. OMP 인증·모델·제공자 설정을 확인하고 다시 시도하세요."
      : "Connection check failed. Check OMP authentication, model and provider settings, then retry.",
    disconnected: ko
      ? "사용할 설치본을 선택해 연결을 확인하세요."
      : "Choose an installation to check the connection.",
    incompatible: ko
      ? "설치본을 검증하지 못했습니다. 공식 서명된 OMP를 선택하세요."
      : "Could not verify the installation. Choose an officially signed copy of OMP.",
    profile: recovery.profile[ko ? 0 : 1],
    ready: ko ? "연결 검증됨" : "Connection verified",
    management:
      current?.management === "noModels"
        ? ko
          ? "관리 전용 · 기본 모델을 확인할 수 없습니다."
          : "Management only. No available model."
        : ko
          ? "관리 전용 · 기본 연결을 시작하지 못했습니다."
          : "Management only. Normal startup failed.",
  }
  return (
    <div className="grid min-w-0 gap-4 wrap-anywhere break-keep">
      {current ? (
        <section className="grid gap-2">
          <div id={current.candidateId} className="grid gap-1">
            <h2>
              {ko ? "현재 선택" : "Current selection"}: {source[current.source]} · OMP{" "}
              {current.version}
            </h2>
            <p
              role="status"
              className={state === "ready" ? "text-(--success)" : "text-(--warning)"}
            >
              {states[state]}
              {state === "ready" && ` · RPC-UI v${current.protocol}`}
            </p>
            <code className="select-text text-(--muted)">{current.path}</code>
          </div>
          {state === "management" && (
            <div className="actions justify-between">
              <p className="hint flex-[1_1_260px]">
                {ko
                  ? "대화를 전송하지 않습니다. 제공자·모델에서 구성을 확인하고 다시 연결하세요."
                  : "Chat is disabled. Check Providers & models and reconnect."}
              </p>
              {!reviewing && connect(current.candidateId)}
            </div>
          )}
        </section>
      ) : !reviewing && (!progress || cancelled) ? (
        <p
          role={connectionError ? "alert" : "status"}
          className={connectionError ? "feedback" : ""}
        >
          {states[state]}
        </p>
      ) : null}
      {progress && (
        <div className="grid gap-1">
          <p role={failed ? "alert" : "status"} className="feedback">
            {cancelled !== "select" && (
              <strong className={progress.code ? "" : "text-(--accent)"}>
                {steps[progress.step]}
                {progress.code ? ": " : "…"}
              </strong>
            )}
            {progress.code && recovery[progress.code][ko ? 0 : 1]}
            {cancelled &&
              current &&
              (ko ? " 현재 선택을 유지합니다." : " Your selection is unchanged.")}
          </p>
          {progress.target && !cancelled && (
            <>
              <h2>
                {ko ? "대상" : "Target"}: OMP {progress.target.version}
              </h2>
              <code className="select-text">{progress.target.path}</code>
              {!failed && <p className="hint">{verification}</p>}
            </>
          )}
        </div>
      )}
      {updates && !reviewing && !pending && !failed && <OmpCheck updates={updates} ko={ko} />}
      {!updates && offer && preview?.noUpdate && (
        <p role="status">
          {ko ? "새 버전이 없습니다. 최신 배포 버전" : "No newer version available. Latest release"}
          : OMP {offer.version}
        </p>
      )}
      {!reviewing && (
        <>
          <ul className="divide-y divide-(--line) empty:hidden">
            {status.candidates.map(({ candidateId, path, version, source: origin }) =>
              current?.candidateId === candidateId ? null : (
                <li className="actions justify-between py-2" key={candidateId}>
                  <div id={candidateId} className="grid min-w-0 flex-[1_1_288px] gap-1">
                    <h2>
                      {source[origin]}
                      {version && ` · OMP ${version}`}
                    </h2>
                    <p className={version ? "hint" : "text-(--warning)"}>
                      {version
                        ? ko
                          ? "서명·버전 확인됨 · RPC-UI 호환성 미확인"
                          : "Signature and version verified · RPC-UI compatibility not checked"
                        : ko
                          ? "서명 또는 버전 미확인 · 선택 불가"
                          : "Signature or version not verified · unavailable"}
                    </p>
                    <code className="select-text text-(--muted)">{path}</code>
                  </div>
                  {version && connect(candidateId)}
                </li>
              ),
            )}
          </ul>
          <fieldset disabled={pending} className="actions min-w-0 border-t border-(--line) pt-4">
            <button
              type="button"
              className="secondary"
              onClick={() => run("inspect", api.inspect())}
            >
              {steps.inspect}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => run("select", api.select({}))}
            >
              {ko ? "다른 설치본 선택" : "Choose another installation"}
            </button>
            {current && (
              <button
                type="button"
                className="secondary"
                ref={cancelled === "upgrade" ? focus : undefined}
                onClick={() => run("update", api.check({ target: "update" }))}
              >
                {steps.update}
              </button>
            )}
            {current?.source !== "managed" && (
              <button
                type="button"
                className={state === "missing" ? "primary" : "secondary"}
                ref={cancelled === "install" ? focus : undefined}
                onClick={() => run("managed", api.check({ target: "managed" }))}
              >
                {steps.managed}
              </button>
            )}
          </fieldset>
        </>
      )}
      {offer && reviewing && (
        <section className="grid min-w-0 gap-2 border-t border-(--line) pt-4">
          <h2 ref={focus} tabIndex={-1}>
            {updating
              ? ko
                ? "업데이트 대상"
                : "Update target"
              : ko
                ? "설치 대상"
                : "Install target"}
            : {replacing ? source.existing : source.managed} · OMP {offer.version}
          </h2>
          <code className="select-text">{offer.path}</code>
          <p className="hint select-text">
            GitHub Releases · can1357/oh-my-pi · {offer.size.toLocaleString(ko ? "ko-KR" : "en-US")}{" "}
            {ko ? "바이트" : "bytes"}
          </p>
          <p>
            {replacing
              ? ko
                ? "이전 파일을 보관하고 선택한 경로의 실행 파일만 교체합니다."
                : "Backs up the current file and replaces only the selected executable."
              : ko
                ? "기존 설치본과 설정을 덮어쓰지 않고 별도로 설치합니다."
                : "Installs separately without replacing existing installations or settings."}
          </p>
          <p className="text-(--warning)">
            {ko ? "호환성 미검증 · " : "Compatibility unverified. "}
            {verification}
          </p>
          <ReleaseNotes notes={offer.notes} ko={ko} />
          <div className="actions justify-end pt-2">
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setPreview(undefined)
                setProgress({ step: action, code: "cancelled" })
              }}
            >
              {ko ? "취소" : "Cancel"}
            </button>
            <button
              type="button"
              disabled={pending}
              className="primary"
              onClick={() => run(action, api.install({ releaseId: offer.releaseId }))}
            >
              {steps[action]}
            </button>
          </div>
        </section>
      )}
    </div>
  )
}
