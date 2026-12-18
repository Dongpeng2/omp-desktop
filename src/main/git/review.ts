import { hash, randomUUID } from "node:crypto"
import { dirname } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type {
  GitDiff,
  GitEntry,
  GitLink,
  GitPreview,
  GitPreviewRequest,
  GitSelection,
  StagedReview,
} from "../../shared/changes"
import { selectedCode, type TextRange } from "../files/selection"
import { DesktopError } from "../ipc"
import type { OwnerContext } from "../protection/records"
import { localBranches } from "./branches"
import { capture } from "./capture"
import { gitCommand } from "./command"
import { compare } from "./compare"
import type { Comparison, Version } from "./comparison"
import { planIndex } from "./plan"
import { SelectionLimit } from "./selection"

export type Source = Parameters<typeof capture>[0] & { revision: number }
type Request = Omit<GitPreviewRequest, "selection"> & { selection: "all" | readonly string[] }
type CodeSelection = GitSelection & {
  comparisonId: string
  blockId: string
  version: "before" | "after"
  page: number
  range: TextRange
}
type Opened = Pick<GitSelection, "id" | "side"> & {
  before: Version
  after: Version
  comparison: Comparison
}

export function source(
  {
    repository,
    root,
    objects,
    assertAccess,
  }: Pick<OwnerContext, "repository" | "root" | "objects" | "assertAccess">,
  currentRevision: () => number,
): Source {
  if (!repository) throw new DesktopError("stale")
  const folder = dirname(objects.directory)
  const revision = currentRevision()
  const check = () => {
    assertAccess()
    if (currentRevision() !== revision || dirname(objects.directory) !== folder)
      throw new DesktopError("stale")
  }
  return { workspace: root, repository, folder, check, revision }
}

function origin({ workspace, repository, folder, revision }: Source) {
  return JSON.stringify([workspace, repository, folder, revision])
}

function display(version: Version) {
  return version && { mode: version.mode, text: version.bytes.toString("utf8") }
}

// ChangesPanel은 문맥을 빼고 묶음마다 이전·이후 순으로 100행씩 표시한다.
function visible(
  blocks: Comparison["blocks"],
  { blockId, version, page }: CodeSelection,
  { startLine, endLine }: { startLine: number; endLine: number },
) {
  let offset = 0
  for (const block of blocks) {
    if (block.id === blockId) {
      const { at, count } = block[version]
      if (startLine <= at || endLine > at + count) return false
      if (version === "after") offset += block.before.count
      const first = offset + startLine - at - 1
      const last = offset + endLine - at - 1
      return Math.floor(first / 100) === page && Math.floor(last / 100) === page
    }
    offset += block.before.count + block.after.count
  }
  return false
}

export class Review {
  private generation = 0
  private current?: {
    link: GitLink
    revision: string
    proof: string
    origin: string
    files: Map<string, GitEntry>
  }
  private opened?: Opened

  async list(source: Source, link: GitLink) {
    const generation = ++this.generation
    this.current = undefined
    this.opened = undefined
    const scope = origin(source)
    const owner = { ...link }
    const result = await capture(source)
    if (generation !== this.generation || scope !== origin(source)) throw new DesktopError("stale")
    const revision = randomUUID()
    const files = new Map<string, GitEntry>()
    for (const [path, { changes }] of result.entries) {
      if (!changes.blocked && !changes.staged && !changes.unstaged && !changes.untracked) continue
      const id = randomUUID()
      files.set(id, Object.freeze({ path, id, ...changes }))
    }
    this.current = { link: owner, revision, files, proof: result.proof, origin: scope }
    return {
      files: Array.from(files.values()),
      branch: result.ref?.slice("refs/heads/".length) ?? null,
      revision,
    }
  }

  private async verified(source: Source, { link, revision }: { link: GitLink; revision: string }) {
    const current = this.current
    const generation = this.generation
    if (
      !current ||
      revision !== current.revision ||
      origin(source) !== current.origin ||
      !isDeepStrictEqual(current.link, link)
    )
      throw new DesktopError("stale")
    const snapshot = await capture(source)
    const check = () => {
      if (
        generation !== this.generation ||
        origin(source) !== current.origin ||
        current.proof !== snapshot.proof
      )
        throw new DesktopError("stale")
      snapshot.originals()
    }
    return { snapshot, check }
  }

  async branches(source: Source, request: { link: GitLink; revision: string }) {
    const { snapshot, check } = await this.verified(source, request)
    check()
    const result = await localBranches(source.workspace.displayPath, snapshot)
    check()
    return result
  }

  async staged(
    source: Source,
    request: { link: GitLink; revision: string },
  ): Promise<StagedReview> {
    const { snapshot, check } = await this.verified({ ...source, readAuthor: true }, request)
    check()
    const files: StagedReview["files"] = []
    for (const [path, { changes }] of snapshot.entries) {
      if (changes.blocked) throw new DesktopError("unsupported")
      if (changes.staged) files.push({ path, staged: changes.staged })
    }
    return {
      branch: snapshot.ref?.slice("refs/heads/".length) ?? null,
      files,
      author: snapshot.author,
    }
  }

  private target(source: Source, { link, id, revision, side }: GitSelection) {
    const current = this.current
    const file = current?.files.get(id)
    if (
      !file?.[side] ||
      !current ||
      current.revision !== revision ||
      origin(source) !== current.origin ||
      !isDeepStrictEqual(current.link, link)
    )
      throw new DesktopError("stale")
    return { current, file }
  }

  private async read(source: Source, request: GitSelection, desired?: Version) {
    const generation = this.generation
    const { current, file } = this.target(source, request)
    const { side } = request
    const result = await capture(source, desired)
    const entry = result.entries.get(file.path)
    if (generation !== this.generation || result.proof !== current.proof || !entry?.changes[side])
      throw new DesktopError("stale")
    const { head, index, work } = entry
    const before = side === "staged" ? head : side === "untracked" ? null : index
    const after = side === "staged" ? index : work
    source.check()
    const comparison = await compare(source.folder, before, after, gitCommand)
    return { result, current, path: file.path, before, after, comparison }
  }

  async diff(source: Source, request: GitSelection): Promise<GitDiff> {
    const generation = ++this.generation
    this.opened = undefined
    const { id, side } = request
    const { result, current, before, after, comparison } = await this.read(source, request)
    result.originals()
    if (generation !== this.generation || origin(source) !== current.origin)
      throw new DesktopError("stale")
    this.opened = { id, side, before, after, comparison }
    return {
      comparisonId: comparison.revision,
      before: display(before),
      after: display(after),
      blocks: [...comparison.blocks],
    }
  }

  private async verify(
    source: Source,
    selected: GitSelection,
    opened: Opened,
    generation: number,
    desired?: Version,
  ) {
    const fresh = await this.read(source, selected, desired)
    const blocks = opened.comparison.blocks
    const next = fresh.comparison.blocks
    if (
      generation !== this.generation ||
      !isDeepStrictEqual(fresh.before, opened.before) ||
      !isDeepStrictEqual(fresh.after, opened.after) ||
      blocks.length !== next.length ||
      blocks.some(
        (block, i) =>
          !isDeepStrictEqual(block.before, next[i]?.before) ||
          !isDeepStrictEqual(block.after, next[i]?.after),
      )
    )
      throw new DesktopError("stale")
    fresh.result.originals()
    return fresh
  }

  async selection(source: Source, request: CodeSelection) {
    const opened = this.opened
    const { comparisonId, id, side, version, range } = request
    if (
      !opened ||
      opened.comparison.revision !== comparisonId ||
      opened.id !== id ||
      opened.side !== side
    )
      throw new DesktopError("stale")
    if (version !== "before" && version !== "after") throw new DesktopError("invalid")
    const { file } = this.target(source, request)
    source.check()
    const original = opened[version]
    if (!original) throw new DesktopError("invalid")
    const code = selectedCode(file.path, original.bytes.toString("utf8"), range)
    if (!visible(opened.comparison.blocks, request, code)) throw new DesktopError("invalid")
    const { current } = await this.verify(source, request, opened, this.generation)
    source.check()
    if (opened !== this.opened || origin(source) !== current.origin) throw new DesktopError("stale")
    return code
  }

  // 비교를 먼저 소비하고 원문·경계를 다시 대조한다. 쓰기 가능 여부는 게시 계획에서만 검사한다.
  private take(source: Source, request: Request) {
    const { comparisonId, id, side, action, selection } = request
    const opened = this.opened
    if (!opened || opened.comparison.revision !== comparisonId) throw new DesktopError("stale")
    // 첫 await 전에 폐기한다. 검증 실패나 중복 요청으로도 다시 사용할 수 없다.
    this.opened = undefined
    const generation = this.generation
    if (opened.id !== id || opened.side !== side) throw new DesktopError("stale")
    if (action !== (side === "staged" ? "unstage" : "stage")) throw new DesktopError("invalid")
    if (selection !== "all" && opened.before?.mode !== opened.after?.mode)
      throw new DesktopError("unsupported")
    const blocks = opened.comparison.blocks
    if (selection !== "all" && (!Array.isArray(selection) || selection.length > blocks.length))
      throw new DesktopError("invalid")
    const picked: GitPreview["selection"] = selection === "all" ? selection : [...selection]
    if (picked !== "all") Object.freeze(picked)
    const selected = { id, side, link: { ...request.link }, revision: request.revision }
    const consume = () => opened.comparison.consume(comparisonId, picked, action)
    const verify = (desired?: Version) => this.verify(source, selected, opened, generation, desired)
    return { action, picked, generation, consume, verify, blocks, id, side, comparisonId }
  }

  async preview(source: Source, request: GitPreviewRequest) {
    const { action, picked, generation, consume, verify } = this.take(source, request)
    let desired: Version | SelectionLimit
    try {
      desired = consume()
    } catch (error) {
      if (!(error instanceof SelectionLimit)) throw error
      desired = error
    }
    const { path, current } = await verify()
    source.check()
    if (generation !== this.generation || origin(source) !== current.origin)
      throw new DesktopError("stale")
    if (desired instanceof SelectionLimit) return { limit: desired.limit }
    return { path, action, selection: picked, result: display(desired) }
  }

  async plan(source: Source, request: Request) {
    const { action, picked, generation, consume, verify, blocks, id, side, comparisonId } =
      this.take(source, request)
    const desired = consume()
    const derive = async (refresh: boolean) => {
      const { result, current, path, before, after, comparison } = await verify(desired)
      let selectedVersion = desired
      if (refresh) {
        const ids = picked === "all" ? null : new Set(picked)
        const selection = ids
          ? comparison.blocks.filter((_, i) => ids.has(blocks[i]?.id ?? "")).map(({ id }) => id)
          : "all"
        selectedVersion = comparison.select(comparison.revision, selection, action)
      }
      const index = planIndex(result, path, selectedVersion)
      const scopeSha256 = hash(
        "sha256",
        JSON.stringify([
          origin(source),
          current.link,
          current.revision,
          result.proof,
          id,
          path,
          side,
          action,
          comparisonId,
          before && [before.mode, hash("sha256", before.bytes)],
          after && [after.mode, hash("sha256", after.bytes)],
          blocks,
          picked,
          index.work,
          index.object,
          index.candidateSha256,
        ]),
      )
      result.originals()
      if (generation !== this.generation || origin(source) !== current.origin)
        throw new DesktopError("stale")
      return {
        action,
        path,
        desired,
        link: Object.freeze({ ...current.link }),
        location: Object.freeze(result.location),
        proof: result.proof,
        scopeSha256,
        ...index,
      }
    }
    const plan = await derive(false)
    if (generation !== this.generation) throw new DesktopError("stale")
    // 재확인은 같은 비교의 원문과 경계를 다시 대조하되 새 선택이나 게시용 바이트를 주지 않는다.
    async function refresh() {
      const fresh = await derive(true)
      return {
        action: fresh.action,
        rootIdentity: fresh.rootIdentity,
        adminIdentity: fresh.adminIdentity,
        scopeSha256: fresh.scopeSha256,
        originalIdentity: fresh.originalIdentity,
        originalSha256: fresh.originalSha256,
        candidateSha256: fresh.candidateSha256,
        mtime: fresh.mtime,
      }
    }
    const check = () => {
      source.check()
      if (generation !== this.generation || origin(source) !== this.current?.origin)
        throw new DesktopError("stale")
    }
    // O1으로 새 원문이 생긴 뒤에도 원래 조회의 작업 파일·참조·인덱스는 같아야 한다.
    async function recheck() {
      check()
      const result = await capture(source)
      result.originals()
      if (result.proof !== plan.proof) throw new DesktopError("stale")
      check()
    }
    return Object.freeze({
      ...plan,
      selection: picked,
      folder: source.folder,
      refresh,
      check,
      recheck,
    })
  }
}
