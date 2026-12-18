import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import type { BrowserWindow } from "electron"
import { z } from "zod"
import {
  agentDefinitionBodyApi,
  agentDefinitionsApi,
  closeAgentDefinitionsApi,
  compareAgentDefinitionApi,
  previewAgentDefinitionDeleteApi,
} from "../shared/agent-definitions"
import { catalogApi } from "../shared/catalog"
import type { ModelChoice } from "../shared/chat"
import { filesApi } from "../shared/files"
import type { ApprovalMode, Project } from "../shared/runtime"
import {
  type Offer,
  type RuntimeStatus,
  runtimeApi,
  type SettingVersion,
} from "../shared/runtime-api"
import { recordDefinition } from "../shared/setting-record"
import { choose, confirm } from "./dialogs"
import { type bindWindow, DesktopError } from "./ipc"
import { readCatalog, readModels } from "./omp/catalog"
import { chatPolicy } from "./omp/chat-policy"
import { DefinitionReview } from "./omp/definition-summary"
import {
  assertUnchanged,
  discover,
  type Executable,
  identify,
  install,
  latest,
  managedPath,
  type Release,
  recheck,
  replace,
} from "./omp/install"
import { profileHome, readProfile } from "./omp/profile"
import { profileSkills } from "./omp/project-skills"
import { type Frame, Rpc, RpcError } from "./omp/rpc"
import { settingsSource } from "./omp/settings-catalog"
import { inspectRoot } from "./paths"
import type { Sessions } from "./sessions"
import { matchesTools, type ToolMode } from "./tools/registry"
import type { OmpUpdates } from "./updates/omp"

type Candidate = RuntimeStatus["candidates"][number]
type ChatAccess = { check(): void; paths: readonly string[]; initial?: ModelChoice }
type Pending = { offer: Offer; release: Release; previous?: Executable }
type Verification = Pick<NonNullable<RuntimeStatus["current"]>, "protocol" | "management">
const state = z.object({
  sessionId: z.string().min(1),
  isStreaming: z.boolean(),
  isSettled: z.boolean(),
})

const restricted = [
  "--offline",
  "--no-tools",
  "--no-extensions",
  "--no-lsp",
  "--no-pty",
  "--no-title",
  "--no-skills",
  "--no-context-files",
  "--no-rules",
]
const inspectionModel = "openai/gpt-5.2"

// 설치본 서명 검증과 별개로 실제 대화에 사용한 Windows x64 배포 파일만 고른다.
function verifiedChatBuild(exe: Executable) {
  return (
    (exe.version === "19.6.0" &&
      exe.sha256 === "691bdc9e554988fdaa74b6337c2f3d7873742452505c7c18a799e71667b3f4a3") ||
    (exe.version === "19.6.1" &&
      exe.sha256 === "1404178962e67a778da5cbb4d83a4cae92e1e5cd56214caac8cd853fc1435107")
  )
}

// 프로필 경로·설정 외에 readProfile이 허용하는 실행 옵션만 대조한다.
const launchSettings = [
  "PI_NO_TITLE",
  "PI_NO_PTY",
  "PI_NATIVES_DIR",
  "OMP_DAEMON_DIR",
  "OMP_DAEMON_IDLE_GRACE_MS",
]

function installationFields(
  ko: boolean,
  current: Executable | undefined,
  target: Omit<Executable, "identity">,
) {
  const existing = target.source === "existing"
  const fields = [
    {
      label: ko ? "설치 방식" : "Installation type",
      value: existing
        ? ko
          ? "기존 설치본"
          : "Existing installation"
        : ko
          ? "관리형 설치본"
          : "Managed installation",
    },
    {
      label: ko ? "현재 버전" : "Current version",
      value: current?.version ?? (ko ? "선택 안 함" : "None selected"),
      code: !!current,
    },
  ]
  if (current && current.path !== target.path)
    fields.push({ label: ko ? "현재 경로" : "Current path", value: current.path, code: true })
  fields.push(
    { label: ko ? "대상 버전" : "Target version", value: target.version, code: true },
    { label: ko ? "대상 경로" : "Target path", value: target.path, code: true },
    { label: "SHA-256", value: target.sha256, code: true },
  )
  return fields
}

function checkedProfile(cwd: string) {
  try {
    return readProfile(cwd)
  } catch (error) {
    if (error instanceof DesktopError) throw new DesktopError("profile")
    throw error
  }
}

function guardFrame(frame: Frame, controlled: boolean) {
  if (frame.type === "notice" && frame.source === "session-persistence")
    throw new DesktopError("io")
  if (
    !controlled &&
    frame.type === "extension_ui_request" &&
    !["notify", "setStatus", "setWidget", "setTitle"].includes(String(frame.method))
  )
    throw new DesktopError("unsupported")
}

export async function checkRestricted(rpc: Rpc, management = false, toolMode?: ToolMode | "ask") {
  const data = await rpc.request("get_state")
  const safe = state
    .extend({
      dumpTools: z.unknown(),
      model: z.object({ provider: z.string(), id: z.string() }).optional(),
    })
    .safeParse(data)
  if (!safe.success || !matchesTools(safe.data.dumpTools, toolMode))
    throw new DesktopError("unsupported")
  const { model, isStreaming, isSettled } = safe.data
  if (isStreaming || !isSettled) throw new DesktopError("busy")
  if (management && (!model || `${model.provider}/${model.id}` !== inspectionModel))
    throw new DesktopError("unsupported")
}

export class Runtime {
  private candidates: Candidate[] = []
  private readonly verified = new Map<string, { exe: Executable; checkedAt: number }>()
  private selected?: { exe: Executable; candidateId: string } & Verification
  private pending: { settings?: Pending; notice?: Pending } = {}
  private state: RuntimeStatus["state"] = "checking"
  private readonly neutral: string
  private readonly connections = new Set<Rpc>()
  private sessions?: Sessions
  private readonly definitions = new DefinitionReview(() =>
    this.exclusive(async () => {
      const selected = this.selected
      const sessions = this.sessions
      if (!selected || this.state !== "ready" || !sessions) throw new DesktopError("disconnected")
      if (selected.protocol !== 2 || !verifiedChatBuild(selected.exe))
        throw new DesktopError("unsupported")
      return sessions.agentDefinitions(() => {
        if (this.selected !== selected) throw new DesktopError("conflict")
        this.checkPath(selected.exe)
        return selected.candidateId
      })
    }),
  )
  private changing?: ReturnType<typeof Promise.withResolvers<void>>

  constructor(
    private readonly win: BrowserWindow,
    private readonly db: DatabaseSync | undefined,
    private readonly userData: string,
    private readonly korean: () => boolean,
    private readonly updates: OmpUpdates,
  ) {
    this.neutral = join(userData, "connection")
  }

  get active() {
    return Boolean(this.changing)
  }
  get idle() {
    return this.changing?.promise
  }
  get pids() {
    return Array.from(this.connections, (rpc) => rpc.pid)
  }

  get reportProcesses(): Iterable<{ readonly pid: number }> {
    return this.connections.values()
  }

  get status(): RuntimeStatus {
    const selected = this.selected
    return {
      state: this.state,
      candidates: this.candidates,
      current: selected && {
        ...this.candidate(selected.exe, selected.candidateId),
        version: selected.exe.version,
        protocol: selected.protocol,
        management: selected.management,
      },
    }
  }

  private async inspectProfileSkills() {
    const selected = this.selected
    if (!this.db || !selected || this.state !== "ready") throw new DesktopError("disconnected")
    if (selected.protocol !== 2 || !verifiedChatBuild(selected.exe))
      throw new DesktopError("unsupported")
    const { exe } = selected
    this.checkPath(exe)
    const home = profileHome(process.env)
    const root = inspectRoot(home)
    if (root.displayPath !== home) throw new DesktopError("denied")
    const ko = this.korean()
    const contents = this.win.webContents
    let stale = false
    const invalidate = () => {
      stale = true
    }
    const check = () => {
      if (stale || this.selected !== selected || this.win.isDestroyed() || contents.isDestroyed())
        throw new DesktopError("stale")
    }
    const recheck = () => {
      check()
      this.checkPath(exe)
      if (profileHome(process.env) !== home || !isDeepStrictEqual(inspectRoot(home), root))
        throw new DesktopError("stale")
    }
    contents.on("did-start-navigation", invalidate)
    contents.on("render-process-gone", invalidate)
    try {
      await confirm(this.win, ko, {
        title: ko
          ? "사용자 프로필의 Skill 폴더를 확인할까요?"
          : "Inspect Skill folders in your user profile?",
        fields: [
          ...installationFields(ko, exe, exe),
          { label: ko ? "사용자 홈" : "User home", value: home, code: true },
          {
            label: ko ? "확인할 폴더" : "Folder to inspect",
            value: join(home, ".agents", "skills"),
            code: true,
          },
        ],
        notice: ko
          ? "이번 한 번만 바로 아래 폴더명과 SKILL.md 유무를 확인합니다. 본문·설정·인증은 읽지 않으며 상위 탐색·실행·저장은 하지 않습니다. .agent/skills, .omp/agent/skills, 플러그인과 관리형 Skill은 제외합니다. 폴더명은 실제 이름과 다를 수 있으며 활성·적용 여부는 알 수 없습니다."
          : "Checks immediate folder names and the presence of SKILL.md once. Does not read contents, settings or credentials, search parents, run or save anything. Excludes .agent/skills, .omp/agent/skills, plugins and managed Skills. Names may differ from Skill names. Activation and use are unknown.",
        action: ko ? "폴더 확인" : "Inspect folders",
      })
      recheck()
      const result = await profileSkills(root, this.db, check)
      recheck()
      return result
    } finally {
      contents.off("did-start-navigation", invalidate)
      contents.off("render-process-gone", invalidate)
    }
  }

  private definitionConsent(action: "view" | "compare" | "removal") {
    return (scope: "project" | "user", name: string) => {
      const ko = this.korean()
      const field = {
        label: scope === "project" ? (ko ? "프로젝트" : "Project") : ko ? "사용자" : "User",
        value: name,
      }
      return confirm(
        this.win,
        ko,
        action === "removal"
          ? {
              title: ko ? "삭제 시 영향을 확인할까요?" : "Preview removal?",
              fields: [field],
              notice: ko
                ? "프로젝트와 사용자 폴더에서 같은 이름의 정의가 남을지 확인합니다. 저장하거나 삭제하지 않으며 OMP로 보내지 않습니다."
                : "Check whether a definition with this name would remain in the project or user folder. Nothing will be saved, deleted, or sent to OMP.",
              action: ko ? "영향 확인" : "Preview impact",
            }
          : action === "compare"
            ? {
                title: ko ? "변경 전후를 비교할까요?" : "Compare your changes?",
                fields: [field],
                notice: ko
                  ? "원문 일부를 다시 표시합니다. 제안은 저장되거나 OMP로 전송되지 않습니다."
                  : "Parts of the original will be shown again. Your changes won’t be saved or sent to OMP.",
                action: ko ? "비교" : "Compare",
              }
            : {
                title: ko ? "정의 본문을 열까요?" : "View definition text?",
                fields: [field],
                notice: ko
                  ? "민감한 내용이 포함될 수 있습니다. 화면에만 표시하며 OMP로 전송하지 않습니다."
                  : "May contain sensitive information. Shown here only, not sent to OMP.",
                action: ko ? "본문 보기" : "View text",
              },
      )
    }
  }

  bind(handle: ReturnType<typeof bindWindow>, sessions?: Sessions) {
    this.sessions = sessions
    handle(catalogApi, () => this.exclusive(() => this.observe(readCatalog)))
    // 한 창의 마지막 요약표에만 연결한다. 경로·지문은 창에 전달하지 않는다.
    let table:
      | {
          selection: Runtime["selected"]
          projectId: string
          workspaceId: string
          preview: ReturnType<Sessions["recordedSettings"]>["preview"]
        }
      | undefined
    handle(runtimeApi.settingsSource, ({ candidateId }) => {
      table = undefined
      return this.exclusive(async () => ({ version: this.settingsVersion(candidateId) }))
    })
    const withSettings = <T>(
      candidateId: string,
      read: (owner: Sessions, version: SettingVersion) => T,
    ) =>
      this.exclusive(async () => {
        const version = this.settingsVersion(candidateId)
        const selected = this.selected
        if (!sessions) throw new DesktopError("disconnected")
        const result = read(sessions, version)
        if (this.selected !== selected || this.settingsVersion(candidateId) !== version)
          throw new DesktopError("stale")
        return result
      })
    handle(runtimeApi.recordedSettings, ({ candidateId, projectId, workspaceId }) => {
      table = undefined
      return withSettings(candidateId, (owner) => {
        const { records, preview } = owner.recordedSettings({ projectId, workspaceId })
        table = { selection: this.selected, projectId, workspaceId, preview }
        return records
      })
    })
    handle(runtimeApi.settingRecord, ({ candidateId, projectId, workspaceId, id }) => {
      table = undefined
      return withSettings(candidateId, (owner, version) => {
        if (!recordDefinition(id, version)) throw new DesktopError("unsupported")
        return owner.settingRecord({ projectId, workspaceId }, version, id)
      })
    })
    handle(runtimeApi.previewSetting, ({ candidateId, projectId, workspaceId, id, value }) =>
      withSettings(candidateId, () => {
        const current = table
        table = undefined
        if (
          !current ||
          current.selection !== this.selected ||
          current.projectId !== projectId ||
          current.workspaceId !== workspaceId
        )
          throw new DesktopError("stale")
        const result = current.preview({ id, value })
        table = current
        return result
      }),
    )
    handle(filesApi.profileSkills, () => this.exclusive(() => this.inspectProfileSkills()))
    handle(agentDefinitionsApi, () => this.definitions.list())
    handle(closeAgentDefinitionsApi, () => {
      this.definitions.close()
      return null
    })
    handle(agentDefinitionBodyApi, ({ id }) =>
      this.definitions.body(id, this.definitionConsent("view")),
    )
    handle(compareAgentDefinitionApi, (input) =>
      this.definitions.compare(input, this.definitionConsent("compare")),
    )
    handle(previewAgentDefinitionDeleteApi, ({ id }) =>
      this.definitions.deletionImpact(id, this.definitionConsent("removal")),
    )
    handle(runtimeApi.inspect, () => this.exclusive(() => this.inspect()))
    handle(runtimeApi.select, ({ candidateId }) =>
      this.exclusive(async () => {
        this.sessions?.requireIdle()
        const previous = candidateId && this.verified.get(candidateId)
        if (candidateId && !previous) throw new DesktopError("stale")
        let exe: Executable
        if (previous) {
          exe = await recheck(this.userData, previous.exe, performance.now() - previous.checkedAt)
        } else {
          const path = await choose(this.win, "exe")
          try {
            exe = await identify(this.userData, path)
          } catch {
            throw new DesktopError("unsupported")
          }
        }
        const ko = this.korean()
        await confirm(this.win, ko, {
          title: ko ? "이 설치본으로 OMP에 연결할까요?" : "Connect using this installation?",
          fields: [
            {
              label: ko ? "출처" : "Source",
              value: ko ? "서명된 로컬 실행 파일" : "Signed local executable",
            },
            ...installationFields(ko, this.selected?.exe, exe),
          ],
          notice: ko
            ? "승인하면 열려 있는 세션의 연결을 끊고 이 설치본을 실행합니다. 기존 OMP 설정과 인증을 사용합니다."
            : "Connecting closes any open session connection and runs this executable. Uses your existing OMP configuration and credentials.",
          action: ko ? "연결" : "Connect",
        })
        await this.release()
        return this.activate(exe)
      }),
    )
    handle(runtimeApi.check, ({ target, noticeId }) =>
      this.exclusive(async () => {
        const previous = this.selected?.exe
        if (target === "update" && !previous)
          throw new DesktopError(noticeId ? "stale" : "notFound")
        const release = previous ? await this.updates.foreground(noticeId) : await latest()
        const path =
          target === "update" && previous?.source === "existing"
            ? previous.path
            : managedPath(this.userData, release.version)
        const offer: Offer = {
          releaseId: randomUUID(),
          version: release.version,
          size: release.size,
          notes: release.notes,
          path,
          target,
        }
        this.pending[noticeId ? "notice" : "settings"] = { offer, release, previous }
        return offer
      }),
    )
    handle(runtimeApi.install, ({ releaseId }) => this.exclusive(() => this.apply(releaseId)))
  }

  settingsVersion(candidateId: string) {
    if (!this.selected || (this.state !== "ready" && this.state !== "management"))
      throw new DesktopError("disconnected")
    if (this.selected.candidateId !== candidateId) throw new DesktopError("stale")
    const { exe } = this.selected
    this.checkPath(exe)
    const source = settingsSource(exe)
    if (!source) throw new DesktopError("unsupported")
    return source.version
  }

  async exclusive<T>(run: () => Promise<T>) {
    if (this.active) throw new DesktopError("busy")
    this.changing = Promise.withResolvers<void>()
    try {
      return await run()
    } finally {
      this.changing.resolve()
      this.changing = undefined
    }
  }

  async release(projectId?: string) {
    await this.sessions?.release(projectId)
  }

  private candidate(exe: Executable, candidateId: string): Candidate {
    return { candidateId, path: exe.path, version: exe.version, source: exe.source }
  }

  private remember(exe: Executable, checkedAt = -Infinity) {
    for (const [id, item] of this.verified) {
      if (item.exe.path === exe.path) this.verified.delete(id)
    }
    const candidateId = randomUUID()
    this.verified.set(candidateId, { exe, checkedAt })
    return this.candidate(exe, candidateId)
  }

  private async inspect() {
    this.sessions?.requireIdle()
    await this.release()
    const stored = this.db
      ?.prepare("SELECT runtimePath, runtimeIdentity FROM appState WHERE id=1")
      .get()
    const paths = new Set(await discover(this.userData))
    if (typeof stored?.runtimePath === "string" && isAbsolute(stored.runtimePath))
      paths.add(stored.runtimePath)
    this.verified.clear()
    this.candidates = await Promise.all(
      Array.from(paths, async (path) => {
        try {
          return this.remember(await identify(this.userData, path), performance.now())
        } catch {
          return { candidateId: randomUUID(), path, source: "existing" as const }
        }
      }),
    )
    const prior = Array.from(this.verified.values()).find(
      ({ exe }) => exe.identity === stored?.runtimeIdentity && exe.path === stored.runtimePath,
    )
    this.definitions.close()
    this.selected = undefined
    this.pending = {}
    this.state = !paths.size ? "missing" : !this.verified.size ? "incompatible" : "disconnected"
    if (prior) {
      try {
        await this.activate(prior.exe)
      } catch (error) {
        this.state =
          error instanceof DesktopError && error.code === "profile" ? "profile" : "failed"
      }
    }
    if (!this.selected) this.updates.select(undefined)
    return this.status
  }

  private invalidate() {
    this.definitions.close()
    this.selected = undefined
    this.pending = {}
    this.state = "failed"
    this.updates.select(undefined)
  }

  private checkPath(exe: Executable) {
    if (!this.db || this.win.isDestroyed()) throw new DesktopError("denied")
    const rows = this.db.prepare("SELECT displayPath FROM workspaces").all()
    if (
      rows.some(({ displayPath }) => {
        const rel = relative(String(displayPath), exe.path)
        return !isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\")
      })
    )
      throw new DesktopError("denied")
    try {
      assertUnchanged(exe)
    } catch (error) {
      if (this.selected?.exe === exe) this.invalidate()
      throw error
    }
  }

  private async start(
    exe: Executable,
    cwd: string,
    mode: ApprovalMode,
    args: string[],
    target?:
      | "permissions"
      | { onExit: (rpc: Rpc) => void; onFrame: (frame: Frame) => void; toolMode?: ToolMode },
  ) {
    const session = target === "permissions" ? undefined : target
    const { fingerprint, agent, defaultModel, chatSafe, watched } = checkedProfile(cwd)
    this.checkPath(exe)
    const selected = this.selected
    const policy =
      target && chatSafe && selected?.protocol === 2 && verifiedChatBuild(exe)
        ? chatPolicy(this.userData)
        : undefined
    const controlled = session?.toolMode !== undefined
    if ((target === "permissions" || controlled) && !policy)
      throw new DesktopError(chatSafe ? "unsupported" : "profile")
    const workspace = policy && inspectRoot(cwd)
    const environment = policy && launchSettings.map((name) => process.env[name])
    if (controlled) args.push("--tools", "ask")
    if (policy) args.push(...policy.args)
    let started: Rpc | undefined
    const rpc = await Rpc.start(
      exe.path,
      cwd,
      mode,
      (frame) => {
        guardFrame(frame, controlled)
        session?.onFrame(frame)
      },
      {
        args,
        onExit: () => {
          if (started && this.connections.delete(started)) session?.onExit(started)
        },
      },
    )
    started = rpc
    this.connections.add(rpc)
    try {
      const check = () => {
        if (target && this.selected !== selected) throw new DesktopError("stale")
        if (!this.connections.has(rpc)) throw new DesktopError("disconnected")
        this.checkPath(exe)
        if (workspace && inspectRoot(cwd).identity !== workspace.identity)
          throw new DesktopError("conflict")
        const current = checkedProfile(cwd)
        if (policy && !current.chatSafe) throw new DesktopError("profile")
        if (
          current.fingerprint !== fingerprint ||
          (environment && launchSettings.some((name, i) => process.env[name] !== environment[i]))
        )
          throw new DesktopError("conflict")
        policy?.check()
      }
      check()
      if (controlled && rpc.protocol !== 2) throw new DesktopError("unsupported")
      let chat: ChatAccess | undefined
      if (policy && rpc.protocol === 2) {
        const slash = defaultModel?.indexOf("/") ?? -1
        chat = {
          check,
          paths: [cwd, exe.path, policy.file, ...watched],
          initial:
            defaultModel && slash > 0 && !defaultModel.includes(":")
              ? { provider: defaultModel.slice(0, slash), id: defaultModel.slice(slash + 1) }
              : undefined,
        }
      }
      return { rpc, fingerprint, agent, chat }
    } catch (error) {
      await this.finish(rpc)
      throw error
    }
  }

  async startSession(
    cwd: string,
    mode: ApprovalMode,
    seed: string,
    onExit: (rpc: Rpc) => void,
    onFrame: (frame: Frame) => void,
    toolMode?: ToolMode,
  ) {
    if (!this.selected || this.state !== "ready") throw new DesktopError("disconnected")
    return this.start(this.selected.exe, cwd, mode, [...restricted, "--session-id", seed], {
      onExit,
      onFrame,
      toolMode,
    })
  }

  async observe<T>(
    read: (rpc: Rpc) => Promise<T>,
    exe = this.selected?.exe,
    management = this.state === "management",
  ) {
    if (!exe) throw new DesktopError("notFound")
    mkdirSync(this.neutral, { recursive: true })
    const args = [...restricted, "--no-session"]
    if (management) args.push("--model", inspectionModel)
    const { rpc } = await this.start(exe, this.neutral, "always-ask", args)
    try {
      await checkRestricted(rpc, management)
      return await read(rpc)
    } finally {
      await this.finish(rpc)
    }
  }

  private async verify(exe: Executable): Promise<Verification> {
    const management = !this.selected || this.state === "management"
    const supported = exe.version === "19.6.0" || exe.version === "19.6.1"
    mkdirSync(this.neutral, { recursive: true })
    const preflight = supported && checkedProfile(this.neutral).needsCatalog
    if (preflight) {
      const empty = await this.observe(
        async (rpc) => ((await readModels(rpc)).length === 0 ? rpc.protocol : undefined),
        exe,
        true,
      )
      if (empty !== undefined) {
        if (!management) throw new DesktopError("disconnected")
        return { protocol: empty, management: "noModels" }
      }
    }
    try {
      return await this.observe(async (rpc) => ({ protocol: rpc.protocol }), exe, false)
    } catch (error) {
      if (
        !supported ||
        preflight ||
        !management ||
        !(error instanceof RpcError) ||
        error.code !== "disconnected"
      )
        throw error
      return this.observe(
        async (rpc) => ({ protocol: rpc.protocol, management: "startupFailed" as const }),
        exe,
        true,
      )
    }
  }

  async finish(rpc: Rpc) {
    try {
      await rpc.close()
    } catch (error) {
      await rpc.terminate()
      throw error
    }
  }

  async verifyMode(project: Project, mode: ApprovalMode) {
    if (!this.selected || this.state !== "ready") throw new DesktopError("disconnected")
    const { rpc, chat } = await this.start(
      this.selected.exe,
      project.displayPath,
      mode,
      [...restricted, "--no-session"],
      "permissions",
    )
    try {
      if (!chat) throw new DesktopError("unsupported")
      await checkRestricted(rpc)
      chat.check()
    } finally {
      await this.finish(rpc)
    }
  }

  private async activate(exe: Executable) {
    this.sessions?.requireIdle()
    const verified = await this.verify(exe).catch((error) => {
      if (!this.selected) {
        const code = error instanceof Error && "code" in error && error.code
        this.state =
          code === "profile" ? "profile" : code === "unsupported" ? "incompatible" : "failed"
      }
      throw error
    })
    this.checkPath(exe)
    if (!this.db) throw new DesktopError("io")
    this.db
      .prepare("UPDATE appState SET runtimePath=?,runtimeIdentity=? WHERE id=1")
      .run(exe.path, exe.identity)
    const candidate = this.remember(exe)
    this.candidates = [candidate, ...this.candidates.filter((x) => x.path !== exe.path)]
    this.definitions.close()
    this.selected = { exe, candidateId: candidate.candidateId, ...verified }
    this.pending = {}
    this.state = verified.management ? "management" : "ready"
    this.updates.select(exe)
    return this.status
  }

  private async apply(releaseId: string) {
    this.sessions?.requireUpdate()
    const origin = this.pending.notice?.offer.releaseId === releaseId ? "notice" : "settings"
    const pending = this.pending[origin]
    if (
      !pending ||
      pending.offer.releaseId !== releaseId ||
      pending.previous !== this.selected?.exe
    )
      throw new DesktopError("stale")
    this.pending[origin] = undefined
    const { offer, release, previous } = pending
    if (previous) this.checkPath(previous)
    if (
      offer.target === "update" &&
      previous &&
      release.version.localeCompare(previous.version, "en", { numeric: true }) <= 0
    )
      throw new DesktopError("unsupported")
    const ko = this.korean()
    const updating = offer.target === "update"
    const replacing = updating && previous?.source === "existing"
    const action = updating ? (ko ? "업데이트" : "Update") : ko ? "설치" : "Install"
    await confirm(this.win, ko, {
      title: ko ? `OMP를 ${action}할까요?` : `${action} OMP?`,
      fields: [
        { label: ko ? "출처" : "Source", value: "can1357/oh-my-pi · GitHub Releases" },
        ...installationFields(ko, previous, {
          source: replacing ? "existing" : "managed",
          version: release.version,
          path: offer.path,
          sha256: release.sha256,
        }),
        {
          label: ko ? "파일 크기" : "File size",
          value: `${release.size.toLocaleString(ko ? "ko-KR" : "en-US")} ${ko ? "바이트" : "bytes"}`,
        },
        {
          label: ko ? "변경 범위" : "Impact",
          value: replacing
            ? ko
              ? "이전 파일을 보관하고 선택한 경로의 실행 파일만 교체합니다."
              : "Backs up the current file and replaces only the selected executable."
            : ko
              ? "기존 설치본과 설정을 덮어쓰지 않고 별도로 설치합니다."
              : "Installs separately without replacing existing installations or settings.",
        },
      ],
      notice: ko
        ? "승인하면 열려 있는 세션의 연결을 끊고 필요한 경우 파일을 내려받습니다. 서명과 무결성, RPC-UI 연결을 확인한 뒤 이 설치본을 선택합니다."
        : "Approval disconnects any open session and downloads the file if needed. Desktop checks the signature, integrity and RPC-UI connection before selecting this installation.",
      action,
      destructive: replacing,
    })
    this.sessions?.requireUpdate()
    const current = previous ? await this.updates.foreground() : await latest()
    if (!isDeepStrictEqual(current, release)) throw new DesktopError("stale")
    if (!this.db || this.win.isDestroyed()) throw new DesktopError("denied")
    await this.release()
    if (previous) this.checkPath(previous)
    const next = await install(this.userData, release)
    if (next.version !== offer.version) throw new DesktopError("conflict")
    if (!updating || previous?.source !== "existing") return this.activate(next)
    await this.verify(next)
    this.sessions?.requireIdle()
    this.checkPath(previous)
    const rollback = await replace(previous, next)
    try {
      const actual = await identify(this.userData, previous.path)
      if (actual.version !== release.version) throw new DesktopError("stale")
      return await this.activate(actual)
    } catch (error) {
      this.invalidate()
      await rollback()
      await this.activate(await identify(this.userData, previous.path))
      throw error
    }
  }
}
