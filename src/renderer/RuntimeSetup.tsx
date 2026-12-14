import { useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import type { Offer, RuntimeStatus } from "../shared/runtime-api"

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

export function RuntimeSetup({
  ko,
  status,
  onStatus,
}: {
  ko: boolean
  status: RuntimeStatus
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
  const [progress, setProgress] = useState<{ step: Step; code?: ErrorCode }>()
  const [preview, setPreview] = useState<{
    offer: Offer
    current: RuntimeStatus["current"]
    noUpdate: boolean
  }>()
  const offer = preview?.current === current ? preview?.offer : undefined
  const updating = offer?.target === "update"
  const replacing = updating && current?.source === "existing"
  const action = updating ? "upgrade" : "install"
  const pending = state === "checking" || (progress && !progress.code)
  const failed = progress?.code && progress.code !== "cancelled"
  const source = {
    existing: ko ? "기존 설치본" : "Existing installation",
    managed: ko ? "관리형 설치본" : "Managed installation",
  }

  async function run(
    step: Step,
    request: Promise<
      { ok: true; data: Offer | RuntimeStatus } | { ok: false; error: { code: ErrorCode } }
    >,
  ) {
    setProgress({ step })
    setPreview(undefined)
    const result = await request.catch(() => null)
    if (!result?.ok) {
      setProgress({ step, code: result?.error.code ?? "disconnected" })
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
          ? "관리 전용 · 기본 모델을 확인할 수 없습니다. 제공자·모델에서 구성을 확인하고 다시 연결하세요. 대화를 전송하지 않습니다."
          : "Management only. No available model. Check Providers & models and reconnect. Chat is disabled."
        : ko
          ? "관리 전용 · 기본 연결을 시작하지 못했습니다. 제공자·모델에서 구성을 확인하고 다시 연결하세요. 대화를 전송하지 않습니다."
          : "Management only. Normal startup failed. Check Providers & models and reconnect. Chat is disabled.",
  }
  return (
    <div className="grid min-w-0 gap-2 text-sm wrap-anywhere break-keep">
      {current && (
        <div>
          <h2>
            {ko ? "현재 선택" : "Current selection"}: {source[current.source]} · OMP{" "}
            {current.version}
          </h2>
          <code className="select-text text-(--muted)">{current.path}</code>
        </div>
      )}
      <p role="status">
        {states[state]}
        {state === "ready" && current && ` · RPC-UI v${current.protocol}`}
      </p>
      {offer && preview?.noUpdate && (
        <p role="status">
          {ko ? "새 버전이 없습니다. 최신 배포 버전" : "No newer version available. Latest release"}
          : OMP {offer.version}
        </p>
      )}
      {(!offer || preview?.noUpdate) && (
        <>
          <ul>
            {status.candidates.map(({ candidateId, path, version, source: origin }) =>
              state === "ready" && current?.candidateId === candidateId ? null : (
                <li
                  className="flex flex-wrap items-center gap-2 border-t border-(--line) py-2"
                  key={candidateId}
                >
                  <div id={candidateId} className="min-w-0 flex-auto">
                    <p>
                      {source[origin]}
                      {version && ` · OMP ${version}`}
                    </p>
                    <code className="select-text text-(--muted)">{path}</code>
                    <p className={`text-[13px] ${version ? "text-(--muted)" : "text-(--warning)"}`}>
                      {version
                        ? ko
                          ? "RPC-UI 호환성 미확인"
                          : "RPC-UI compatibility not checked"
                        : ko
                          ? "서명 또는 버전 미확인 · 선택 불가"
                          : "Signature or version not verified · unavailable"}
                    </p>
                  </div>
                  {version && (
                    <button
                      type="button"
                      disabled={pending}
                      aria-describedby={candidateId}
                      className="border border-(--muted)"
                      onClick={() => run("select", api.select({ candidateId }))}
                    >
                      {steps.select}
                    </button>
                  )}
                </li>
              ),
            )}
          </ul>
          <fieldset disabled={pending} className="flex flex-wrap gap-1">
            <button type="button" onClick={() => run("select", api.select({}))}>
              {ko ? "다른 설치본 선택" : "Choose another installation"}
            </button>
            <button type="button" onClick={() => run("inspect", api.inspect())}>
              {steps.inspect}
            </button>
            {current && (
              <button type="button" onClick={() => run("update", api.check({ target: "update" }))}>
                {steps.update}
              </button>
            )}
            {current?.source !== "managed" && (
              <button
                type="button"
                onClick={() => run("managed", api.check({ target: "managed" }))}
              >
                {steps.managed}
              </button>
            )}
          </fieldset>
        </>
      )}
      {progress && (
        <p
          role={failed ? "alert" : "status"}
          className={failed ? "text-(--error)" : "text-(--muted)"}
        >
          {steps[progress.step]}
          {progress.code ? `: ${recovery[progress.code][ko ? 0 : 1]}` : "…"}
        </p>
      )}
      {offer && !preview?.noUpdate && (
        <section className="grid min-w-0 gap-2 border-t border-(--line) pt-3">
          <h2 aria-live="polite">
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
          <p className="text-[13px] text-(--muted)">
            GitHub Releases · can1357/oh-my-pi · {offer.size.toLocaleString(ko ? "ko-KR" : "en-US")}{" "}
            {ko ? "바이트" : "bytes"}
          </p>
          <div>
            <h3>{ko ? "변경 사항" : "Release notes"}</h3>
            <p className="max-h-32 select-text overflow-auto whitespace-pre-wrap text-[13px] text-(--muted)">
              {offer.notes || (ko ? "공개된 변경 사항이 없습니다." : "No release notes available.")}
            </p>
          </div>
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
            {ko
              ? "호환성 미검증 · 시스템 확인 창에서 승인한 뒤 다운로드하고 서명, 무결성, RPC-UI 연결을 검사합니다."
              : "Compatibility unverified. After system confirmation, Desktop downloads OMP and checks the signature, integrity and RPC-UI connection."}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={() => setPreview(undefined)}>
              {ko ? "취소" : "Cancel"}
            </button>
            <button
              type="button"
              disabled={pending}
              className="border border-(--accent) bg-(--selected) text-(--accent)"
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
