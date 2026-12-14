import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { BrowserWindow } from "electron"
import { z } from "zod"
import { catalogApi } from "../shared/catalog"
import type { ApprovalMode, Project } from "../shared/runtime"
import { type Offer, type RuntimeStatus, runtimeApi } from "../shared/runtime-api"
import { choose, confirm } from "./dialogs"
import { type bindWindow, DesktopError } from "./ipc"
import { readCatalog, readModels } from "./omp/catalog"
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
import { readProfile } from "./omp/profile"
import { type Frame, Rpc, RpcError } from "./omp/rpc"
import { promptPath } from "./prompt-path"
import type { Sessions } from "./sessions"

type Candidate = RuntimeStatus["candidates"][number]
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

function checkedProfile(cwd: string) {
  try {
    return readProfile(cwd)
  } catch (error) {
    if (error instanceof DesktopError) throw new DesktopError("profile")
    throw error
  }
}

function guardFrame(frame: Frame) {
  if (frame.type === "notice" && frame.source === "session-persistence")
    throw new DesktopError("io")
  if (
    frame.type === "extension_ui_request" &&
    !["notify", "setStatus", "setWidget", "setTitle"].includes(String(frame.method))
  )
    throw new DesktopError("unsupported")
}

export async function checkRestricted(rpc: Rpc, management = false) {
  const data = await rpc.request("get_state")
  const safe = state
    .extend({
      dumpTools: z.array(z.never()),
      model: z.object({ provider: z.string(), id: z.string() }).optional(),
    })
    .safeParse(data)
  if (!safe.success) throw new DesktopError("unsupported")
  const { model, isStreaming, isSettled } = safe.data
  if (isStreaming || !isSettled) throw new DesktopError("busy")
  if (management && (!model || `${model.provider}/${model.id}` !== inspectionModel))
    throw new DesktopError("unsupported")
}

export class Runtime {
  private candidates: Candidate[] = []
  private readonly verified = new Map<string, { exe: Executable; checkedAt: number }>()
  private selected?: { exe: Executable; candidateId: string } & Verification
  private pending?: { offer: Offer; release: Release; previous?: Executable }
  private state: RuntimeStatus["state"] = "checking"
  private readonly neutral: string
  private readonly connections = new Set<Rpc>()
  private sessions?: Sessions
  private changing?: ReturnType<typeof Promise.withResolvers<void>>

  constructor(
    private readonly win: BrowserWindow,
    private readonly db: DatabaseSync | undefined,
    private readonly userData: string,
    private readonly korean: () => boolean,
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

  bind(handle: ReturnType<typeof bindWindow>, sessions?: Sessions) {
    this.sessions = sessions
    handle(catalogApi, () => this.exclusive(() => this.observe(readCatalog)))
    handle(runtimeApi.inspect, () => this.exclusive(() => this.inspect()))
    handle(runtimeApi.select, ({ candidateId }) =>
      this.exclusive(async () => {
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
        await confirm(
          this.win,
          ko,
          ko ? "이 설치본으로 OMP에 연결할까요?" : "Connect using this installation?",
          `OMP ${exe.version}\n\n${ko ? "대상 경로" : "Target path"}:\n${promptPath(exe.path)}\n\n${ko ? "기존 OMP 설정과 인증을 사용합니다." : "Uses your existing OMP configuration and credentials."}`,
          ko ? "연결" : "Connect",
        )
        await this.release()
        return this.activate(exe)
      }),
    )
    handle(runtimeApi.check, ({ target }) =>
      this.exclusive(async () => {
        const previous = this.selected?.exe
        this.pending = undefined
        if (target === "update" && !previous) throw new DesktopError("notFound")
        const release = await latest()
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
        this.pending = { offer, release, previous }
        return offer
      }),
    )
    handle(runtimeApi.install, ({ releaseId }) => this.exclusive(() => this.apply(releaseId)))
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
    this.selected = undefined
    this.state = !paths.size ? "missing" : !this.verified.size ? "incompatible" : "disconnected"
    if (prior) {
      try {
        await this.activate(prior.exe)
      } catch (error) {
        this.state =
          error instanceof DesktopError && error.code === "profile" ? "profile" : "failed"
      }
    }
    return this.status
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
    assertUnchanged(exe)
  }

  private async start(
    exe: Executable,
    cwd: string,
    mode: ApprovalMode,
    args: string[],
    onExit?: (rpc: Rpc) => void,
  ) {
    const { fingerprint, agent } = checkedProfile(cwd)
    this.checkPath(exe)
    let started: Rpc | undefined
    const rpc = await Rpc.start(exe.path, cwd, mode, guardFrame, {
      args,
      onExit: () => {
        if (started && this.connections.delete(started)) onExit?.(started)
      },
    })
    started = rpc
    this.connections.add(rpc)
    try {
      this.checkPath(exe)
      if (checkedProfile(cwd).fingerprint !== fingerprint) throw new DesktopError("conflict")
      return { rpc, fingerprint, agent }
    } catch (error) {
      await this.finish(rpc)
      throw error
    }
  }

  async startSession(cwd: string, mode: ApprovalMode, seed: string, onExit: (rpc: Rpc) => void) {
    if (!this.selected || this.state !== "ready") throw new DesktopError("disconnected")
    return this.start(this.selected.exe, cwd, mode, [...restricted, "--session-id", seed], onExit)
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
    const { rpc } = await this.start(this.selected.exe, project.displayPath, mode, ["--no-session"])
    try {
      if (!state.safeParse(await rpc.request("get_state")).success)
        throw new DesktopError("unsupported")
    } finally {
      await this.finish(rpc)
    }
  }

  private async activate(exe: Executable) {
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
    this.selected = { exe, candidateId: candidate.candidateId, ...verified }
    this.pending = undefined
    this.state = verified.management ? "management" : "ready"
    return this.status
  }

  private async apply(releaseId: string) {
    const pending = this.pending
    this.pending = undefined
    if (
      !pending ||
      pending.offer.releaseId !== releaseId ||
      pending.previous?.identity !== this.selected?.exe.identity
    )
      throw new DesktopError("stale")
    const { offer, release, previous } = pending
    if (
      offer.target === "update" &&
      previous &&
      release.version.localeCompare(previous.version, "en", { numeric: true }) <= 0
    )
      throw new DesktopError("unsupported")
    const ko = this.korean()
    const updating = offer.target === "update"
    const action = updating ? (ko ? "업데이트" : "Update") : ko ? "설치" : "Install"
    await confirm(
      this.win,
      ko,
      `OMP ${action}`,
      [
        `${ko ? "출처" : "Source"}: can1357/oh-my-pi · GitHub Releases`,
        `${ko ? "버전" : "Version"}: ${previous?.version ?? "—"} → ${release.version}`,
        `${ko ? "대상 경로" : "Target path"}:\n${promptPath(offer.path)}`,
        `SHA-256: ${release.sha256}`,
      ].join("\n\n"),
      action,
    )
    if (!this.db || this.win.isDestroyed()) throw new DesktopError("denied")
    await this.release()
    if (previous) this.checkPath(previous)
    const next = await install(this.userData, release)
    if (next.version !== offer.version) throw new DesktopError("conflict")
    if (!updating || previous?.source !== "existing") return this.activate(next)
    await this.verify(next)
    this.checkPath(previous)
    const rollback = await replace(previous, next)
    try {
      const actual = await identify(this.userData, previous.path)
      if (actual.version !== release.version) throw new DesktopError("stale")
      return await this.activate(actual)
    } catch (error) {
      this.selected = undefined
      this.state = "failed"
      await rollback()
      await this.activate(await identify(this.userData, previous.path))
      throw error
    }
  }
}
