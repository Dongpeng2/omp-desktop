import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { BrowserWindow } from "electron"
import { z } from "zod"
import type { ApprovalMode, Project } from "../shared/runtime"
import { type Offer, type RuntimeStatus, runtimeApi } from "../shared/runtime-api"
import { choose, confirm } from "./dialogs"
import { type bindWindow, DesktopError } from "./ipc"
import {
  assertUnchanged,
  discover,
  type Executable,
  identify,
  install,
  latest,
  managedPath,
  type Release,
  replace,
} from "./omp/install"
import { Rpc } from "./omp/rpc"

type Candidate = RuntimeStatus["candidates"][number]
const state = z.object({
  sessionId: z.string().min(1),
  isStreaming: z.boolean(),
  isSettled: z.boolean(),
})

export class Runtime {
  private candidates: Candidate[] = []
  private verified = new Map<string, Executable>()
  private selected?: { exe: Executable; candidateId: string; protocol: number }
  private pending?: { offer: Offer; release: Release; previous?: Executable }
  private state: RuntimeStatus["state"] = "checking"
  private readonly neutral: string
  private readonly probes = new Set<Rpc>()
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
    return Boolean(this.changing) || this.probes.size > 0
  }
  get idle() {
    return this.changing?.promise
  }
  get pids() {
    return Array.from(this.probes, (rpc) => rpc.pid)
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
      },
    }
  }

  bind(handle: ReturnType<typeof bindWindow>) {
    handle(runtimeApi.inspect, () => this.exclusive(() => this.inspect()))
    handle(runtimeApi.select, ({ candidateId }) =>
      this.exclusive(async () => {
        const previous = candidateId && this.verified.get(candidateId)
        if (candidateId && !previous) throw new DesktopError("stale")
        const path = previous ? previous.path : await choose(this.win, "exe")
        let exe: Executable
        try {
          exe = await identify(this.userData, path)
        } catch {
          throw new DesktopError("unsupported")
        }
        if (previous && previous.identity !== exe.identity) throw new DesktopError("stale")
        const ko = this.korean()
        await confirm(
          this.win,
          ko,
          ko ? "이 설치본으로 OMP에 연결할까요?" : "Connect using this installation?",
          `OMP ${exe.version}\n${exe.path}\n\n${ko ? "기존 OMP 설정과 인증을 사용합니다." : "Uses your existing OMP configuration and credentials."}`,
          ko ? "연결" : "Connect",
        )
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
    } catch (error) {
      if (!this.selected && !(error instanceof DesktopError && error.code === "cancelled")) {
        this.state =
          error instanceof DesktopError && error.code === "unsupported" ? "incompatible" : "failed"
      }
      throw error
    } finally {
      this.changing.resolve()
      this.changing = undefined
    }
  }

  private candidate(exe: Executable, candidateId: string): Candidate {
    return { candidateId, path: exe.path, version: exe.version, source: exe.source }
  }

  private remember(exe: Executable) {
    const candidateId = randomUUID()
    this.verified.set(candidateId, exe)
    return this.candidate(exe, candidateId)
  }

  private async inspect() {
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
          return this.remember(await identify(this.userData, path))
        } catch {
          return { candidateId: randomUUID(), path, source: "existing" as const }
        }
      }),
    )
    const prior = Array.from(this.verified.values()).find(
      (x) => x.identity === stored?.runtimeIdentity && x.path === stored.runtimePath,
    )
    this.selected = undefined
    this.state = !paths.size ? "missing" : !this.verified.size ? "incompatible" : "disconnected"
    if (prior) {
      try {
        await this.activate(prior)
      } catch {
        this.state = "failed"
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

  private async verify(exe: Executable, mode: ApprovalMode = "always-ask", project?: Project) {
    mkdirSync(this.neutral, { recursive: true })
    this.checkPath(exe)
    const args = project ? ["--no-session"] : ["--no-session", "--no-tools", "--offline"]
    const rpc = await Rpc.start(
      exe.path,
      project?.displayPath ?? this.neutral,
      mode,
      (frame) => {
        if (
          frame.type === "extension_ui_request" &&
          !["notify", "setStatus", "setWidget", "setTitle"].includes(String(frame.method))
        ) {
          throw new DesktopError("unsupported")
        }
      },
      { args },
    )
    this.probes.add(rpc)
    try {
      if (!state.safeParse(await rpc.request("get_state")).success)
        throw new DesktopError("unsupported")
      return rpc.protocol
    } finally {
      await this.finish(rpc)
    }
  }

  private async finish(rpc: Rpc) {
    try {
      await rpc.close()
    } catch (error) {
      await rpc.terminate()
      throw error
    } finally {
      this.probes.delete(rpc)
    }
  }

  async verifyMode(project: Project, mode: ApprovalMode) {
    if (!this.selected) throw new DesktopError("disconnected")
    await this.verify(this.selected.exe, mode, project)
  }

  private async activate(exe: Executable) {
    const protocol = await this.verify(exe)
    this.checkPath(exe)
    if (!this.db) throw new DesktopError("io")
    this.db
      .prepare("UPDATE appState SET runtimePath=?,runtimeIdentity=? WHERE id=1")
      .run(exe.path, exe.identity)
    const candidate = this.remember(exe)
    this.candidates = [candidate, ...this.candidates.filter((x) => x.path !== exe.path)]
    this.selected = { exe, candidateId: candidate.candidateId, protocol }
    this.pending = undefined
    this.state = "ready"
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
      `can1357/oh-my-pi · GitHub Releases\n${previous?.version ?? "—"} → ${release.version}\n${offer.path}\nSHA-256: ${release.sha256}`,
      action,
    )
    if (!this.db || this.win.isDestroyed()) throw new DesktopError("denied")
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
