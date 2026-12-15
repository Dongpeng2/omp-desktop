import { useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import {
  type Channel,
  type DesktopUpdate,
  type UpdateAccount,
  updateFailure,
} from "../shared/updates"
import { RetainedDrafts } from "./RetainedDrafts"
import { CheckedAt, ReleaseNotes } from "./RuntimeSetup"

type AccountAction = "accounts" | "select" | "disconnect" | "issue" | "login"
type Request = Promise<{ ok: true; data: unknown } | { ok: false; error: { code: ErrorCode } }>

function accountError(action: AccountAction, code: ErrorCode, ko: boolean) {
  if (code === "cancelled") return ko ? "취소했습니다." : "Cancelled."
  if (code === "busy")
    return ko
      ? "열린 확인창을 닫은 뒤 다시 시도하세요."
      : "Close the other confirmation window and retry."
  if (action === "issue")
    return ko
      ? "GitHub를 열지 못했습니다. 기본 브라우저를 확인하고 다시 시도하세요."
      : "Could not open GitHub. Check your default browser and retry."
  if (action === "accounts")
    return ko
      ? "계정을 찾지 못했습니다. GitHub CLI 버전과 로그인 상태를 확인하고 다시 시도하세요."
      : "Could not list accounts. Check your GitHub CLI version and sign-in, then retry."
  if (code === "denied")
    return ko
      ? "저장소 읽기 권한이 있는 GitHub CLI 계정을 선택하세요."
      : "Choose a GitHub CLI account with read access to this repository."
  if (code === "disconnected" || code === "invalid")
    return ko
      ? "인증 정보를 확인하지 못했습니다. 다시 로그인하세요."
      : "Could not verify credentials. Sign in again."
  return ko
    ? "계정을 변경하지 못했습니다. 네트워크와 Windows 저장 권한을 확인한 뒤 다시 시도하세요."
    : "Could not change accounts. Check your connection and Windows storage permissions, then retry."
}

function Account({ ko, account }: { ko: boolean; account?: UpdateAccount }) {
  const api = window.desktop.desktopUpdate
  const [logins, setLogins] = useState<string[]>()
  const [progress, setProgress] = useState<{ action: AccountAction; code?: ErrorCode }>()
  const pending = !!progress && !progress.code
  async function run(action: AccountAction, request: Request) {
    if (action === "accounts") setLogins(undefined)
    setProgress({ action })
    const reply = await request.catch(() => null)
    if (!reply?.ok) {
      setProgress({ action, code: reply?.error.code ?? "io" })
      return
    }
    setLogins(Array.isArray(reply.data) ? reply.data : undefined)
    setProgress(undefined)
  }
  const messages = {
    accounts: ko ? "GitHub CLI 계정을 찾고 있습니다…" : "Looking for GitHub CLI accounts…",
    select: ko ? "선택한 계정을 확인하고 있습니다…" : "Checking the selected account…",
    disconnect: ko ? "연결 해제를 확인하고 있습니다…" : "Confirming disconnection…",
    login: ko ? "로그인을 확인하고 있습니다…" : "Checking sign-in…",
    issue: ko ? "GitHub 열기를 확인하고 있습니다…" : "Confirming access to GitHub…",
  }
  const code = progress?.code
  return (
    <fieldset className="grid min-w-0 gap-2 border-t border-(--line) pt-4" disabled={pending}>
      <div className="actions justify-between">
        <h2>{ko ? "업데이트 읽기 계정" : "Update account"}</h2>
        {account && (
          <div className="actions">
            <span className="select-text">
              @{account.login} · {account.source === "gh" ? "GitHub CLI" : ko ? "토큰" : "Token"}
            </span>
            <button type="button" onClick={() => run("disconnect", api.disconnect())}>
              {ko ? "연결 해제" : "Disconnect"}
            </button>
          </div>
        )}
      </div>
      <p className="hint">
        {ko
          ? "배포판에서는 Dongpeng2/omp-desktop의 비공개 릴리스를 30분마다 확인합니다. 프로젝트 계정과 GitHub CLI 로그인은 바뀌지 않습니다."
          : "Release builds check private releases in Dongpeng2/omp-desktop every 30 minutes. Your project account and GitHub CLI login stay unchanged."}
      </p>
      <div className="actions">
        <button className="secondary" type="button" onClick={() => run("accounts", api.accounts())}>
          {ko ? "GitHub CLI 계정 찾기" : "Find GitHub CLI accounts"}
        </button>
      </div>
      {logins &&
        (logins.length ? (
          <div className="actions">
            {logins.map((login) => (
              <button
                type="button"
                className="secondary"
                key={login}
                onClick={() => run("select", api.select({ login }))}
              >
                {ko ? `@${login} 선택` : `Select @${login}`}
              </button>
            ))}
          </div>
        ) : (
          <p className="hint" role="status">
            {ko ? "GitHub CLI에 로그인한 계정이 없습니다." : "No accounts signed in to GitHub CLI."}
          </p>
        ))}
      <div className="actions mt-1">
        <button
          className="secondary"
          type="button"
          aria-describedby="token-scope"
          onClick={() => run("login", api.login())}
        >
          {ko ? "토큰으로 연결" : "Connect with token"}
        </button>
        <button
          type="button"
          aria-describedby="token-scope"
          onClick={() => run("issue", api.issue())}
        >
          {ko ? "GitHub에서 토큰 만들기" : "Create token on GitHub"}
        </button>
      </div>
      <p className="hint" id="token-scope">
        {ko
          ? "토큰 연결은 저장소 소유자 전용입니다. 세분화된 토큰(fine-grained)에 만료일을 지정하고 이 저장소만 선택한 뒤 Contents를 읽기 전용으로 설정하세요."
          : "Only the repository owner can connect with a token. Use an expiring fine-grained token for this repository only and set Contents to read-only."}
      </p>
      {progress && (
        <p role={code && code !== "cancelled" ? "alert" : "status"} className="feedback">
          {code ? accountError(progress.action, code, ko) : messages[progress.action]}
        </p>
      )}
    </fieldset>
  )
}

function Release({
  ko,
  status,
  channel,
}: {
  ko: boolean
  status: DesktopUpdate
  channel: Channel
}) {
  const { current, target, account, checkedAt } = status
  const variant = target === "Installed" && ko ? "설치형" : target
  const api = window.desktop.desktopUpdate
  const [progress, setProgress] = useState<{
    action: "check" | "review"
    code?: ErrorCode
    checkedAt?: number
    reviewed?: string
  }>()
  const pending = !!progress && !progress.code
  const code = progress?.checkedAt === checkedAt ? progress?.code : undefined
  const checking = status.channel !== channel || (pending && progress.action === "check")
  const state = checking
    ? "checking"
    : code && code !== "cancelled"
      ? updateFailure(code, progress?.action === "review")
      : status.state
  const renewed =
    state === "deferred" && (status.offer?.id !== progress?.reviewed || code === "cancelled")
  const offer = (state === "available" || renewed) && target && account ? status.offer : undefined
  async function run(action: "check" | "review", request: Request) {
    const reviewed = action === "review" ? offer?.id : undefined
    setProgress({ action, reviewed })
    const result = await request.catch(() => null)
    setProgress(
      result?.ok ? undefined : { action, checkedAt, code: result?.error.code ?? "io", reviewed },
    )
  }
  const messages = {
    unselected: ko
      ? "업데이트를 확인하려면 GitHub 계정을 선택하세요."
      : "Choose a GitHub account to check for updates.",
    checking: ko ? "새 버전을 확인하고 있습니다…" : "Checking for updates…",
    available: ko ? "새 버전이 있습니다." : "Update available.",
    current: ko ? "이 채널의 최신 버전입니다." : "Up to date on this channel.",
    credentials: ko
      ? "인증 정보가 만료되었거나 사용할 수 없습니다. 다시 로그인하거나 계정을 변경하세요."
      : "Credentials expired or unavailable. Sign in again or choose another account.",
    failed: ko
      ? "업데이트 확인 실패. 네트워크를 확인하고 다시 시도하세요."
      : "Update check failed. Check your connection and retry.",
    denied: ko
      ? "접근이 거부되었습니다. 저장소 읽기 권한이 있는 계정을 선택하세요."
      : "Access denied. Choose an account with read access to this repository.",
    unverified: ko
      ? "서명 또는 파일 무결성을 확인할 수 없어 설치할 수 없습니다. 공식 배포판인지 확인하고 다시 시도하세요."
      : "Could not verify the signature or file integrity. Nothing was installed. Check the release source and retry.",
    downloading: ko
      ? "업데이트를 다운로드하고 검증하고 있습니다…"
      : "Downloading and verifying the update…",
    deferred: ko
      ? "설치 보류. 실행 중인 작업과 대기 중인 요청을 마친 뒤 다시 확인하세요."
      : "Installation deferred. Finish active tasks and pending requests, then check again.",
    changed: ko
      ? "업데이트 대상이 변경되었습니다. 다시 확인하세요."
      : "The update target changed. Check again.",
    interrupted: ko
      ? "업데이트를 진행하지 못했습니다. 계정과 네트워크를 확인하고 다시 시도하세요."
      : "Could not continue. Check your account and connection and retry.",
  }
  const blocked =
    !target ||
    [
      "unverified",
      "deferred",
      "credentials",
      "denied",
      "failed",
      "changed",
      "interrupted",
    ].includes(state)
  const unavailable = ko
    ? "설치형 또는 Portable 배포판에서만 업데이트를 확인할 수 있습니다."
    : "Use an Installed or Portable build to check for updates."
  return (
    <section className="grid min-w-0 gap-2">
      <div className="actions justify-between">
        <h2>
          OMP Desktop {current}
          {variant && ` · ${variant}`}
        </h2>
        {account && target && (
          <button
            type="button"
            className="secondary"
            disabled={pending || state === "checking" || state === "downloading"}
            onClick={() => run("check", api.check())}
          >
            {ko ? "업데이트 확인" : "Check for updates"}
          </button>
        )}
      </div>
      <p role="status" className={blocked ? "text-(--warning)" : "hint"}>
        {target ? messages[state] : unavailable}
        {target && checkedAt !== undefined && (
          <>
            {" "}
            · {ko ? "최근 확인" : "Last checked"} <CheckedAt ko={ko} time={checkedAt} />
          </>
        )}
      </p>
      {offer && (
        <section className="grid min-w-0 gap-2 border-t border-(--line) pt-4">
          <h2>
            {ko ? "업데이트 대상" : "Update target"}: OMP Desktop {offer.version} ·{" "}
            {offer.channel === "stable" ? "Stable" : "Beta"}
          </h2>
          <p className="hint select-text">
            GitHub Releases · Dongpeng2/omp-desktop ·{" "}
            {offer.size.toLocaleString(ko ? "ko-KR" : "en-US")} {ko ? "바이트" : "bytes"}
          </p>
          <p>
            {ko
              ? "새 버전은 별도 폴더에 저장하고 Desktop을 다시 시작합니다. 현재 실행 파일은 유지합니다."
              : "Saves the new version in a separate folder, keeps the current executable and restarts Desktop."}
          </p>
          <p className="hint">
            {ko
              ? "검토할 때 서명을 확인합니다. 다음 창에서 승인한 뒤에만 다운로드하며 OMP는 바뀌지 않습니다."
              : "Review checks the signature. The download requires your approval in the next window. OMP stays unchanged."}
          </p>
          <ReleaseNotes key={offer.id} ko={ko} notes={offer.notes} />
          <div className="actions justify-end pt-2">
            <button
              type="button"
              className="primary"
              disabled={pending}
              onClick={() => run("review", api.update({ releaseId: offer.id }))}
            >
              {ko ? "Desktop 업데이트 검토" : "Review Desktop update"}
            </button>
          </div>
        </section>
      )}
      {pending && progress.action === "review" && state !== "downloading" && (
        <p role="status" className="feedback">
          {ko
            ? "서명과 업데이트 대상을 확인하고 있습니다…"
            : "Checking the signature and update target…"}
        </p>
      )}
      {code === "cancelled" && (
        <p role="status" className="feedback">
          {ko
            ? "취소했습니다. 현재 버전을 유지합니다."
            : "Cancelled. Your current version is unchanged."}
        </p>
      )}
    </section>
  )
}

export function Updates({
  ko,
  readOnly,
  status,
  channel,
  onChannel,
}: {
  ko: boolean
  readOnly: boolean
  status: DesktopUpdate
  channel: Channel
  onChannel: (channel: Channel) => void
}) {
  const selected = readOnly ? status.channel : channel
  return (
    <div className="grid min-w-0 gap-4 wrap-anywhere break-keep">
      <Release
        key={`${selected}:${status.account?.source}:${status.account?.login}`}
        ko={ko}
        status={status}
        channel={selected}
      />
      <section>
        <label className="setting-row">
          {ko ? "업데이트 채널" : "Update channel"}
          <select
            disabled={readOnly}
            value={selected}
            onChange={(event) => onChannel(event.target.value as Channel)}
            aria-describedby="channel-scope"
          >
            <option value="stable">Stable</option>
            <option value="beta">Beta</option>
          </select>
        </label>
        <p className="hint" id="channel-scope">
          {ko
            ? "이 앱에 바로 적용됩니다. Beta에는 정식판과 베타 버전이 포함됩니다."
            : "Applies to this app immediately. Beta includes both stable and beta releases."}
        </p>
      </section>
      <RetainedDrafts ko={ko} />
      <Account ko={ko} account={status.account} />
    </div>
  )
}
