import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { type BrowserWindow, shell } from "electron"
import {
  type BinaryTarget,
  type Channel,
  type DesktopUpdate,
  type UpdateAccount,
  updateFailure,
} from "../../shared/updates"
import { confirm, loginToken } from "../dialogs"
import { DesktopError } from "../ipc"
import { type AccountStore, accounts, type Binding, credentials } from "./accounts"
import {
  type Auth,
  download,
  identify,
  type PreparedFile,
  readSignature,
  releaseRows,
  repository,
} from "./github"
import { type Candidate, candidate, verifiedManifest } from "./releases"

export type PackageIdentity = { sha256: string; inventorySha256: string }
export type Distribution = {
  target: BinaryTarget
  recovered?: boolean
  key: string
  requireIdle(): void
  prepare(): Promise<PreparedFile>
  drop(path: string): Promise<void>
  destination(release: Candidate): string
  capacity(size: number): Promise<{ required: number; available: number }>
  activate(
    release: Candidate,
    identity: PackageIdentity,
    file: string,
    signal: AbortSignal,
  ): Promise<void>
}

const issueUrl =
  "https://github.com/settings/personal-access-tokens/new?name=OMP%20Desktop%20updates&target_name=Dongpeng2&contents=read&expires_in=90"

function current(signal: AbortSignal) {
  if (signal.aborted) throw new DesktopError("stale")
}

function identity({ id, login, source, expiresAt }: Binding) {
  return { id, login, source, expiresAt }
}

export class DesktopUpdates {
  private scope = new AbortController()
  private pending?: Promise<void>
  private release?: { target: Candidate; verified?: PackageIdentity }
  private status: DesktopUpdate
  private binding?: ReturnType<typeof identity>
  private choosing = false
  private reviewing = false
  private logins: string[] = []

  constructor(
    private readonly win: BrowserWindow,
    private readonly korean: () => boolean,
    version: string,
    channel: Channel,
    private readonly store: AccountStore | undefined,
    private readonly distribution: Distribution | undefined,
    private readonly changed: () => void,
  ) {
    this.status = { current: version, channel, target: distribution?.target, state: "unselected" }
    try {
      const saved = store?.load()
      if (saved) this.binding = identity(saved)
      this.status.account = this.publicAccount()
      if (!store) this.status.state = "credentials"
      else if (!distribution) this.status.state = "unverified"
    } catch {
      this.status.state = "credentials"
    }
  }

  get state() {
    return this.status
  }

  private publicAccount(): UpdateAccount | undefined {
    if (this.binding) return { login: this.binding.login, source: this.binding.source }
  }

  private reset(channel: Channel) {
    this.scope.abort()
    this.scope = new AbortController()
    this.pending = undefined
    this.release = undefined
    this.logins = []
    this.status = {
      current: this.status.current,
      target: this.distribution?.target,
      channel,
      account: this.publicAccount(),
      state: !this.distribution ? "unverified" : this.binding ? "checking" : "unselected",
    }
    this.changed()
    void this.check()
  }

  close() {
    this.scope.abort()
    this.binding = undefined
    this.release = undefined
  }

  channelChanged(channel: Channel) {
    if (channel !== this.status.channel && !this.scope.signal.aborted) this.reset(channel)
  }

  private async accountAction(run: (signal: AbortSignal, store: AccountStore) => Promise<void>) {
    if (!this.store) throw new DesktopError("disconnected")
    if (this.choosing) throw new DesktopError("busy")
    this.choosing = true
    try {
      const { signal } = this.scope
      current(signal)
      await run(signal, this.store)
    } finally {
      this.choosing = false
    }
  }

  async accounts() {
    const { signal } = this.scope
    this.logins = []
    const names = await accounts()
    current(signal)
    this.logins = names
    return names
  }

  private async connect(auth: Auth, signal: AbortSignal, store: AccountStore, selected?: string) {
    current(signal)
    const user = await identify(auth, signal)
    current(signal)
    if (selected && user.login !== selected) throw new DesktopError("denied")
    const ko = this.korean()
    const expires = user.expiresAt
    const validate = () => {
      current(signal)
      if (expires !== undefined && expires <= Date.now()) throw new DesktopError("disconnected")
    }
    validate()
    await confirm(
      this.win,
      ko,
      {
        title: ko
          ? "이 계정으로 Desktop 업데이트를 확인할까요?"
          : "Use this account for Desktop updates?",
        fields: [
          { label: ko ? "계정" : "Account", value: `@${user.login} · ID ${user.id}` },
          { label: ko ? "저장소" : "Repository", value: repository },
          {
            label: ko ? "확인 방식" : "Source",
            value:
              auth.source === "gh"
                ? "GitHub CLI"
                : ko
                  ? "세분화된 개인용 액세스 토큰"
                  : "Fine-grained personal access token",
          },
          ...(expires === undefined
            ? []
            : [{ label: ko ? "만료" : "Expires", value: new Date(expires).toISOString() }]),
          ...(this.binding
            ? [{ label: ko ? "교체할 계정" : "Replaces", value: `@${this.binding.login}` }]
            : []),
        ],
        notice: ko
          ? "이 앱의 기존 업데이트 연결을 대체하고 30분마다 릴리스를 읽습니다. 프로젝트 계정은 바꾸지 않습니다. Windows 사용자 암호화로 이 PC에 보관합니다. 같은 Windows 계정으로 실행한 다른 프로그램이나 도구도 읽을 수 있습니다."
          : "Replaces this app's update connection and reads releases every 30 minutes. Your project account is unchanged. Stored on this PC with Windows user encryption. Other programs or tools running as the same Windows user can also read it.",
        action: ko ? "계정 연결" : "Connect account",
      },
      signal,
    )
    validate()
    const binding: Binding = {
      source: auth.source,
      ...user,
      ...(auth.source === "token" ? { token: auth.token } : {}),
    }
    store.save(binding)
    this.binding = identity(binding)
    this.reset(this.status.channel)
  }

  select(login: string) {
    return this.accountAction(async (signal, store) => {
      if (!this.logins.includes(login)) throw new DesktopError("stale")
      const ko = this.korean()
      await confirm(
        this.win,
        ko,
        {
          title: ko ? "GitHub CLI 계정을 확인할까요?" : "Check this GitHub CLI account?",
          fields: [
            { label: ko ? "계정" : "Account", value: `@${login}` },
            { label: ko ? "저장소" : "Repository", value: repository },
          ],
          notice: ko
            ? "선택한 계정으로 GitHub에서 저장소 읽기 권한을 확인합니다. CLI 기본 계정은 변경하지 않습니다."
            : "Checks repository read access on GitHub with the selected account. Your default CLI account will not change.",
          action: ko ? "계정 확인" : "Check account",
        },
        signal,
      )
      current(signal)
      await this.connect(await credentials({ login, source: "gh" }), signal, store, login)
    })
  }

  login() {
    return this.accountAction(async (signal, store) => {
      const ko = this.korean()
      const token = await loginToken(
        this.win,
        ko,
        {
          title: ko ? "GitHub 계정을 확인할까요?" : "Verify your GitHub account?",
          fields: [
            { label: ko ? "저장소" : "Repository", value: repository },
            {
              label: ko ? "필요한 권한" : "Required access",
              value: ko
                ? "소유자 · 이 저장소의 콘텐츠 읽기 전용"
                : "Owner · Contents read-only for this repository",
            },
          ],
          notice: ko
            ? "이 저장소만 선택한 토큰을 사용하세요. 확인할 때 GitHub API에만 전송합니다. 다음 단계에서 계정과 교체 범위를 확인하면 Windows 사용자 암호화로 이 PC에 저장합니다."
            : "Use a token limited to this repository. Verification sends it only to the GitHub API. It is stored on this PC with Windows user encryption only after you review the account and confirm replacement.",
          action: ko ? "계정 확인" : "Check account",
        },
        signal,
      )
      await this.connect({ source: "token", token }, signal, store)
    })
  }

  async issue() {
    const ko = this.korean()
    const { signal } = this.scope
    await confirm(
      this.win,
      ko,
      {
        title: ko ? "GitHub에서 토큰을 만들까요?" : "Create a token on GitHub?",
        fields: [
          {
            label: ko ? "브라우저에서 열기" : "Open in browser",
            value: "github.com/settings/personal-access-tokens/new",
          },
          { label: ko ? "저장소" : "Repository", value: repository },
        ],
        notice: ko
          ? "소유자 계정으로 이 저장소만 선택하세요. 콘텐츠 읽기 전용 권한과 만료일을 확인한 뒤 직접 발급하세요."
          : "Use the owner account and select only this repository. Verify read-only Contents permission and expiration before issuing the token yourself.",
        action: ko ? "GitHub 열기" : "Open GitHub",
      },
      signal,
    )
    current(signal)
    await shell.openExternal(issueUrl)
    return {}
  }

  disconnect() {
    return this.accountAction(async (signal, store) => {
      const account = this.binding
      if (!account) throw new DesktopError("notFound")
      const ko = this.korean()
      await confirm(
        this.win,
        ko,
        {
          title: ko ? "업데이트 계정 연결을 해제할까요?" : "Disconnect the update account?",
          fields: [{ label: ko ? "계정" : "Account", value: `@${account.login}` }],
          notice: ko
            ? "이 앱의 계정 선택과 저장된 인증만 제거합니다. GitHub 토큰을 폐기하거나 CLI에서 로그아웃하지 않습니다."
            : "Removes only this app's account selection and saved credentials. Your GitHub token is not revoked and the CLI stays signed in.",
          action: ko ? "연결 해제" : "Disconnect",
          destructive: true,
        },
        signal,
      )
      current(signal)
      store.clear()
      this.binding = undefined
      this.reset(this.status.channel)
    })
  }

  private async lookup(host: Distribution, signal: AbortSignal) {
    current(signal)
    const account = this.store?.load()
    if (
      !account ||
      !isDeepStrictEqual(this.binding, identity(account)) ||
      (account.expiresAt !== undefined && account.expiresAt <= Date.now())
    )
      throw new DesktopError("disconnected")
    const auth = await credentials(account)
    current(signal)
    const remote = await identify(auth, signal)
    if (remote.id !== account.id || remote.login !== account.login) throw new DesktopError("denied")
    current(signal)
    const rows = await releaseRows(auth, signal)
    current(signal)
    return { auth, release: candidate(rows, this.status.current, this.status.channel, host.target) }
  }

  private failed(error: unknown) {
    this.release = undefined
    this.status = {
      ...this.status,
      state: updateFailure(
        error instanceof Error && "code" in error ? error.code : "io",
        this.reviewing,
      ),
      checkedAt: Date.now(),
      offer: undefined,
    }
    this.changed()
  }

  check(): Promise<void> {
    const host = this.distribution
    const { signal } = this.scope
    if (!host || !this.binding || signal.aborted || this.reviewing) return Promise.resolve()
    if (this.pending) return this.pending
    this.status = { ...this.status, state: "checking" }
    this.pending = this.lookup(host, signal)
      .then(({ release }) => {
        current(signal)
        const id = isDeepStrictEqual(this.release?.target, release)
          ? this.status.offer?.id
          : undefined
        if (!id) this.release = release && { target: release }
        this.status = {
          ...this.status,
          checkedAt: Date.now(),
          state: release ? "available" : "current",
          offer: release
            ? {
                id: id ?? randomUUID(),
                version: release.version,
                channel: release.channel,
                size: release.binary.size,
                notes: release.notes,
              }
            : undefined,
        }
        this.changed()
      })
      .catch((error) => {
        if (!signal.aborted) this.failed(error)
      })
      .finally(() => {
        if (!signal.aborted) this.pending = undefined
      })
    this.changed()
    return this.pending
  }

  async update(id: string) {
    const host = this.distribution
    const selected = this.release
    const offer = this.status.offer
    if (!host || !selected || offer?.id !== id) throw new DesktopError("stale")
    const release = selected.target
    if (this.reviewing || this.pending || this.choosing) throw new DesktopError("busy")
    this.reviewing = true
    const { signal } = this.scope
    const verify = async () => {
      const result = await this.lookup(host, signal)
      if (!isDeepStrictEqual(result.release, release)) throw new DesktopError("stale")
      const signature = await readSignature(result.auth, release.signature, signal)
      current(signal)
      return { identity: verifiedManifest(signature, host.key, release), auth: result.auth }
    }
    let reviewed: PackageIdentity | undefined
    try {
      const { identity } = await verify()
      if (selected.verified && !isDeepStrictEqual(selected.verified, identity))
        throw new DesktopError("stale")
      reviewed = identity
      const ko = this.korean()
      const destination = host.destination(release)
      const space = await host.capacity(release.binary.size)
      host.requireIdle()
      const bytes = (n: number) =>
        `${n.toLocaleString(ko ? "ko-KR" : "en-US")} ${ko ? "바이트" : "bytes"}`
      current(signal)
      await confirm(
        this.win,
        ko,
        {
          title: ko ? "OMP Desktop을 업데이트할까요?" : "Update OMP Desktop?",
          fields: [
            { label: ko ? "출처" : "Source", value: `${repository} · GitHub Releases` },
            {
              label: ko ? "선택 채널" : "Selected channel",
              value: this.status.channel === "beta" ? "Beta" : "Stable",
            },
            {
              label: ko ? "버전" : "Version",
              value: `${this.status.current} → ${release.version} · ${release.channel === "beta" ? "Beta" : "Stable"}`,
            },
            {
              label: ko ? "설치 방식" : "Package",
              value: host.target === "Portable" ? "Portable" : ko ? "설치형" : "Installed",
            },
            { label: ko ? "대상 경로" : "Destination", value: destination, code: true },
            { label: ko ? "파일 크기" : "Size", value: bytes(release.binary.size) },
            {
              label: ko ? "백업 포함 필요 공간" : "Required with backup",
              value: bytes(space.required),
            },
            { label: ko ? "사용 가능 공간" : "Available", value: bytes(space.available) },
            { label: "SHA-256", value: identity.sha256, code: true },
            {
              label: ko ? "변경 내역" : "Release notes",
              value:
                release.notes.replace(/[\r\n]+/g, " · ") || (ko ? "제공되지 않음" : "Not provided"),
            },
          ],
          notice: ko
            ? "서명 목록을 확인했습니다. 다운로드 후 무결성을 검사하고 작업이 없을 때 앱을 다시 시작합니다. 사용 중이면 보류하며 OMP는 변경하지 않습니다."
            : "The signed manifest was verified. The download will be checked before restarting an idle app. Active work defers installation. OMP stays unchanged.",
          action: ko ? "다운로드 및 업데이트" : "Download and update",
        },
        signal,
      )
      const checked = await verify()
      if (
        !isDeepStrictEqual(identity, checked.identity) ||
        destination !== host.destination(release)
      )
        throw new DesktopError("stale")
      await host.capacity(release.binary.size)
      current(signal)
      host.requireIdle()
      this.status = { ...this.status, state: "downloading", offer: undefined }
      this.changed()
      const file = await host.prepare()
      try {
        host.requireIdle()
        await download(checked.auth, release.binary, identity.sha256, file, signal)
        const final = await verify()
        if (
          !isDeepStrictEqual(identity, final.identity) ||
          destination !== host.destination(release)
        )
          throw new DesktopError("stale")
        current(signal)
        await host.activate(release, identity, file.path, signal)
      } catch (error) {
        await host.drop(file.path)
        throw error
      }
    } catch (error) {
      if (!signal.aborted) {
        const code = error instanceof Error && "code" in error ? error.code : undefined
        if (code === "busy" && reviewed) {
          // 승인과 제안 ID는 폐기한다. 새 검토도 같은 서명 대상에만 허용한다.
          selected.verified = reviewed
          this.status = {
            ...this.status,
            state: "deferred",
            checkedAt: Date.now(),
            offer: { ...offer, id: randomUUID() },
          }
          this.changed()
        } else if (code !== "cancelled" || !this.status.offer) this.failed(error)
      }
      throw error
    } finally {
      this.reviewing = false
      if (signal.aborted) void this.check()
    }
  }
}
