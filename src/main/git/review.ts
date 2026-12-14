import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { GitDiff, GitEntry, GitLink, GitSelection } from "../../shared/changes"
import { DesktopError } from "../ipc"
import { capture } from "./capture"
import { gitCommand } from "./command"
import { compare } from "./compare"
import type { Version } from "./comparison"

type Source = Parameters<typeof capture>[0] & { revision: number }
function display(version: Version) {
  return version && { mode: version.mode, text: version.bytes.toString("utf8") }
}

export class Review {
  private current?: {
    link: GitLink
    revision: string
    proof: string
    projectRevision: number
    files: Map<string, GitEntry>
  }

  async list(source: Source, link: GitLink) {
    this.current = undefined
    const result = await capture(source)
    const revision = randomUUID()
    const files = new Map<string, GitEntry>()
    for (const [path, { changes }] of result.entries) {
      if (!changes.blocked && !changes.staged && !changes.unstaged && !changes.untracked) continue
      const id = randomUUID()
      files.set(id, { path, id, ...changes })
    }
    this.current = { link, revision, files, proof: result.proof, projectRevision: source.revision }
    return {
      files: Array.from(files.values()),
      branch: result.ref?.slice("refs/heads/".length) ?? null,
      revision,
    }
  }

  async diff(source: Source, { link, id, revision, side }: GitSelection): Promise<GitDiff> {
    const current = this.current
    const file = current?.files.get(id)
    if (
      !file?.[side] ||
      !current ||
      current.revision !== revision ||
      source.revision !== current.projectRevision ||
      !isDeepStrictEqual(current.link, link)
    )
      throw new DesktopError("stale")
    const result = await capture(source)
    const entry = result.entries.get(file.path)
    if (this.current !== current || result.proof !== current.proof || !entry?.changes[side])
      throw new DesktopError("stale")
    const { head, index, work } = entry
    const before = side === "staged" ? head : side === "untracked" ? null : index
    const after = side === "staged" ? index : work
    source.check()
    const comparison = await compare(source.folder, before, after, gitCommand)
    result.originals()
    if (this.current !== current) throw new DesktopError("stale")
    return { before: display(before), after: display(after), blocks: [...comparison.blocks] }
  }
}
