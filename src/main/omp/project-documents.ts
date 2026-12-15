import { lstatSync } from "node:fs"
import { opendir } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertDocument } from "../files/browse"
import { DesktopError } from "../ipc"
import { inspectFile } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import type { FileRef } from "../protection/types"
import type { TemplatePath } from "./project-templates"

type ProjectDocument =
  | {
      kind: "present"
      document: { name: string; bytes: Buffer }
      evidence: { parentIdentity: string; before: Extract<FileRef, { exists: true }> }
    }
  | { kind: "missing"; document: null }
  | { kind: "name"; actual: string[] }
  | { kind: "unreadable"; reason: "denied" | "unsupported" | "conflict" | "stale" | "io" }

const paths: readonly TemplatePath[] = ["AGENTS.md", "WORKLOG.md", "DOCUMENTATION.md", "HANDOFF.md"]
const byName = new Map(paths.map((path) => [path.toLowerCase(), path]))

function fileError(error: unknown) {
  if (error instanceof DesktopError) {
    const { code } = error
    if (
      code === "denied" ||
      code === "unsupported" ||
      code === "conflict" ||
      code === "stale" ||
      code === "io"
    )
      return code
  }
  throw error
}

export async function captureProjectDocuments(ctx: WorkspaceContext) {
  const { projectId, workspaceId, generation, root, repository } = ctx
  const rootIdentity = root.identity

  function authorize(path: TemplatePath) {
    if (ctx.sessionId !== null) throw new DesktopError("denied")
    assertDocument(ctx, path)
    if (
      ctx.projectId !== projectId ||
      ctx.workspaceId !== workspaceId ||
      ctx.generation !== generation ||
      ctx.root !== root ||
      ctx.root.identity !== rootIdentity ||
      ctx.repository !== repository
    )
      throw new DesktopError("stale")
  }

  function stamp() {
    const stat = lstatSync(root.displayPath, { bigint: true, throwIfNoEntry: false })
    if (!stat?.isDirectory() || `${stat.dev}:${stat.ino}` !== rootIdentity)
      throw new DesktopError("stale")
    return `${stat.birthtimeNs}:${stat.ctimeNs}:${stat.mtimeNs}`
  }

  authorize("AGENTS.md")
  const version = stamp()
  // NTFS에서 교체 전후의 루트 시각이 같아도 첫 목록 대기 중 바뀐 파일을 구분한다.
  const initial = new Map<TemplatePath, string | null>()
  for (const path of paths) {
    authorize(path)
    try {
      const file = lstatSync(join(root.displayPath, path), { bigint: true, throwIfNoEntry: false })
      initial.set(path, file ? `${file.dev}:${file.ino}` : null)
    } catch {
      // 정체 미확인: 이후에도 읽을 수 없으면 기존 문서별 사유를 유지한다.
    }
  }

  function checkRoot() {
    authorize("AGENTS.md")
    if (stamp() !== version) throw new DesktopError("stale")
  }

  async function list() {
    const names = new Map<TemplatePath, string[]>()
    const alternates: string[] = []
    const config = process.env.PI_CONFIG_DIR?.toLowerCase()
    try {
      for await (const { name } of await opendir(root.displayPath)) {
        const key = name.toLowerCase()
        if (key === ".omp" || key === ".pi" || key === "claude.md" || key === config)
          alternates.push(name)
        const path = byName.get(key)
        if (!path) continue
        const actual = names.get(path)
        if (actual) actual.push(name)
        else names.set(path, [name])
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EPERM" || code === "EACCES") throw new DesktopError("denied")
      throw new DesktopError("io")
    } finally {
      checkRoot()
    }
    return { names, alternates: alternates.sort() }
  }

  async function snapshot(path: TemplatePath, actual?: string[]): Promise<ProjectDocument> {
    authorize(path)
    if (actual && (actual.length !== 1 || actual[0] !== path))
      return { kind: "name", actual: actual.sort() }

    const file = await inspectFile(root, path, 1024 * 1024).catch(fileError)
    authorize(path)
    if (typeof file === "string") return { kind: "unreadable", reason: file }
    const { before, parentIdentity, bytes } = file
    if (
      parentIdentity !== rootIdentity ||
      initial.get(path) !== (before.exists ? before.identity : null)
    )
      throw new DesktopError("stale")
    const name = actual?.[0]
    if (!name && bytes === null) return { kind: "missing", document: null }
    if (!name || !before.exists || bytes === null) throw new DesktopError("stale")
    return {
      kind: "present",
      document: { name, bytes },
      evidence: { parentIdentity, before },
    }
  }

  const { names, alternates } = await list()
  const documents = {} as Record<TemplatePath, ProjectDocument>
  for (const path of paths) documents[path] = await snapshot(path, names.get(path))

  checkRoot()
  const final = await list()
  if (!isDeepStrictEqual(alternates, final.alternates)) throw new DesktopError("stale")
  for (const path of paths) {
    if (!isDeepStrictEqual(documents[path], await snapshot(path, final.names.get(path))))
      throw new DesktopError("stale")
  }
  checkRoot()
  return { documents, warning: alternates.length ? "적용 여부 재확인 필요" : null } as const
}
