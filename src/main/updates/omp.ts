import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { OmpUpdate } from "../../shared/updates"
import { DesktopError } from "../ipc"
import { assertUnchanged, type Executable, latest, type Release } from "../omp/install"

export class OmpUpdates {
  private selected?: Executable
  private pending?: Promise<Release>
  private release?: Release
  private status: OmpUpdate = { state: "unselected" }

  constructor(
    private readonly changed: () => void,
    private readonly lookup: () => Promise<Release> = latest,
  ) {}

  get state(): OmpUpdate {
    return this.status
  }

  select(exe: Executable | undefined) {
    if (isDeepStrictEqual(exe, this.selected)) return
    this.selected = exe && { ...exe }
    this.pending = undefined
    this.release = undefined
    this.status = { state: exe ? "checking" : "unselected" }
    if (exe) void this.check()
    else this.changed()
  }

  async check(): Promise<void> {
    if (this.selected) await this.foreground().catch(() => {})
  }

  async foreground(noticeId?: string): Promise<Release> {
    const exe = this.selected
    const notice = this.status.offer
    if (noticeId !== undefined && noticeId !== notice?.id) throw new DesktopError("stale")
    if (!exe) throw new DesktopError("notFound")
    if (!this.pending) {
      this.pending = this.refresh(exe).finally(() => {
        if (this.selected === exe) this.pending = undefined
      })
      this.status = { ...this.status, state: "checking" }
      this.changed()
    }
    const release = await this.pending
    if (this.selected !== exe || (noticeId !== undefined && notice !== this.status.offer))
      throw new DesktopError("stale")
    return release
  }

  private async read(exe: Executable) {
    assertUnchanged(exe)
    return this.lookup()
  }

  private async refresh(exe: Executable) {
    try {
      const release = await this.read(exe)
      if (this.selected !== exe) throw new DesktopError("stale")
      assertUnchanged(exe)
      const { version, notes, size } = release
      const checkedAt = Date.now()
      if (version.localeCompare(exe.version, "en", { numeric: true }) > 0) {
        const previous = isDeepStrictEqual(this.release, release) && this.status.offer
        this.release = release
        this.status = {
          state: "available",
          checkedAt,
          offer: previous || {
            id: randomUUID(),
            version,
            notes,
            size,
            current: exe.version,
            source: exe.source,
          },
        }
      } else {
        this.release = undefined
        this.status = { state: "current", checkedAt }
      }
      this.changed()
      return release
    } catch (error) {
      if (this.selected !== exe) throw new DesktopError("stale")
      this.release = undefined
      this.status = { state: "failed", checkedAt: Date.now() }
      this.changed()
      throw error instanceof DesktopError ? error : new DesktopError("io")
    }
  }
}
