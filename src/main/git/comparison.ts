import { createHash, randomUUID } from "node:crypto"
import { DesktopError } from "../ipc"
import { type Change, chosen, parseChanges } from "./selection"

export type Version = { mode: "100644" | "100755"; bytes: Buffer } | null
type Selection = readonly string[] | "all"
const empty = Buffer.alloc(0)

function digest(entry: Version) {
  return entry && createHash("sha256").update(entry.bytes).digest("hex")
}

export class Comparison {
  readonly revision = randomUUID()
  readonly blocks: readonly (Change & { id: string })[]
  private consumed = false
  private readonly before: Version
  private readonly after: Version
  private readonly beforeHash: string | null
  private readonly afterHash: string | null

  constructor(before: Version, after: Version, stdout: Buffer) {
    const changes = parseChanges(before?.bytes ?? empty, after?.bytes ?? empty, stdout)
    this.blocks = Object.freeze(
      changes.map((change) =>
        Object.freeze({
          id: randomUUID(),
          before: Object.freeze(change.before),
          after: Object.freeze(change.after),
        }),
      ),
    )
    if (!this.blocks.length && before?.mode === after?.mode) throw new DesktopError("invalid")
    this.before = before && Object.freeze({ mode: before.mode, bytes: before.bytes })
    this.after = after && Object.freeze({ mode: after.mode, bytes: after.bytes })
    this.beforeHash = digest(this.before)
    this.afterHash = digest(this.after)
  }

  select(revision: string, ids: Selection): Version {
    if (this.consumed || revision !== this.revision) throw new DesktopError("stale")
    if (digest(this.before) !== this.beforeHash || digest(this.after) !== this.afterHash)
      throw new DesktopError("conflict")
    if (ids === "all") return this.after
    if (!ids.length || ids.length > this.blocks.length) throw new DesktopError("invalid")
    const requested = new Set(ids)
    const indices = new Set<number>()
    for (const [index, { id }] of this.blocks.entries()) {
      if (requested.has(id)) indices.add(index)
    }
    if (indices.size !== ids.length) throw new DesktopError("invalid")
    if (indices.size === this.blocks.length) return this.after
    if (!this.before || !this.after || this.before.mode !== this.after.mode)
      throw new DesktopError("unsupported")
    return {
      mode: this.before.mode,
      bytes: chosen(this.before.bytes, this.after.bytes, this.blocks, indices),
    }
  }

  consume(revision: string, ids: Selection): Version {
    const result = this.select(revision, ids)
    this.consumed = true
    return result
  }
}
