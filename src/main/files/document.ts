import { hash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { DesktopError } from "../ipc"
import { captureIndex, indexVersion, inspectIndex } from "../protection/git-index"
import { inspectFile } from "../protection/objects"
import type { WorkspaceContext } from "../protection/records"
import { publish } from "../protection/writer"
import { assertDocument } from "./browse"
import { decodeFile, encodeFile } from "./codec"
import type { DraftKey, EditorContent, EditorDrafts } from "./drafts"

const limit = 1024 * 1024

import type { DocumentView } from "../../shared/files"

export async function openDocument(
  ctx: WorkspaceContext,
  drafts: EditorDrafts,
  relativePath: string,
) {
  const { root, workspaceId, generation, repository, objects } = ctx
  const handle = randomUUID()

  function authorize() {
    if (ctx.sessionId !== null) throw new DesktopError("denied")
    if (ctx.generation !== generation || ctx.workspaceId !== workspaceId || ctx.root !== root)
      throw new DesktopError("stale")
    assertDocument(ctx, relativePath)
  }

  async function snapshot() {
    authorize()
    const index = await inspectIndex(root, repository, objects)
    authorize()
    const { before, parentIdentity, bytes } = await inspectFile(root, relativePath, limit)
    authorize()
    if (!before.exists || !bytes) throw new DesktopError("notFound")
    const version = hash(
      "sha256",
      JSON.stringify([workspaceId, root.identity, relativePath, parentIdentity, before]),
    )
    return { version, before, parentIdentity, index, ...decodeFile(bytes) }
  }

  let disk = await snapshot()
  const rootIdentity = root.identity
  const recovered = drafts
    .list(workspaceId, rootIdentity)
    .find((item) => item.relativePath === relativePath)
  await drafts.prepare(recovered)
  authorize()
  function freshKey(): DraftKey {
    return {
      draftId: randomUUID(),
      workspaceId,
      rootIdentity,
      relativePath,
      version: disk.version,
      revision: 0,
    }
  }

  function clean(): EditorContent {
    return { original: disk.text, edited: disk.text, bom: disk.bom, generation }
  }

  let key = recovered ?? freshKey()
  let body = recovered ? drafts.read(recovered) : clean()
  let revision = key.revision

  function guard(expected: number) {
    authorize()
    if (revision !== expected) throw new DesktopError("stale")
    if (key.revision) drafts.guard(key)
    else if (drafts.dirty(rootIdentity, relativePath)) throw new DesktopError("conflict")
  }

  function view(): DocumentView {
    guard(revision)
    return {
      handle,
      relativePath,
      revision,
      original: body.original,
      edited: body.edited,
      current: disk.text,
      bom: body.bom,
      currentBom: disk.bom,
      dirty: key.revision > 0,
      conflict: key.version !== disk.version,
    }
  }

  function encode(edited: string) {
    if (edited.length > limit) throw new DesktopError("unsupported")
    const bytes = encodeFile({ text: body.original, bom: body.bom }, edited)
    if (bytes.length > limit) throw new DesktopError("unsupported")
    return bytes
  }

  function draft(expected: number, edited: string) {
    authorize()
    if (expected !== revision) throw new DesktopError("stale")
    encode(edited)
    const next = { ...body, edited }
    key = drafts.save(key, next)
    body = next
    revision++
    return view()
  }

  function matches(expected: number, current: typeof disk) {
    guard(expected)
    disk = current
    return current.version === key.version
  }

  async function text(expected: number) {
    guard(expected)
    if (!matches(expected, await snapshot())) throw new DesktopError("conflict")
    return key.revision ? decodeFile(encode(body.edited)).text : disk.text
  }

  function complete(current: typeof disk) {
    drafts.complete(key)
    disk = current
    key = freshKey()
    body = clean()
    // 새 암호문은 1부터 시작하지만 열린 문서의 revision은 재사용하지 않는다.
    revision++
    return view()
  }

  async function save(expected: number, confirm: (view: DocumentView) => Promise<boolean>) {
    guard(expected)
    if (!matches(expected, await snapshot()) || !key.revision) return view()
    const { draftId, revision: savedRevision } = key
    const after = encode(body.edited)
    const sha256 = hash("sha256", after)
    if (sha256 === disk.before.sha256) return complete(disk)
    // 인덱스는 편집본 버전이 아니라 이번 저장 승인에만 묶는다.
    const approvedIndex = disk.index
    if ((await confirm(view())) !== true) throw new DesktopError("cancelled")
    guard(expected)
    const source = await snapshot()
    if (!matches(expected, source)) return view()
    if (!isDeepStrictEqual(source.index, approvedIndex)) return { ...view(), conflict: true }
    const index = await captureIndex(root, repository, objects)
    guard(expected)
    const { before, parentIdentity } = source
    if (!isDeepStrictEqual(indexVersion(index), approvedIndex)) throw new DesktopError("conflict")
    // 파일이 분리된 동안에도 모든 원장 트랜잭션에서 초안과 작업 위치를 재검사한다.
    const [id] = await publish({ ...ctx, assertAccess: () => guard(expected) }, [
      {
        actor: { kind: "editor-save", draftId, revision: savedRevision },
        relativePath,
        parentIdentity,
        before,
        after,
        index,
      },
    ])
    guard(expected)
    const current = await snapshot()
    guard(expected)
    const receipt =
      id &&
      ctx.db
        .prepare("SELECT stagedIdentity FROM mutations WHERE id=? AND state='completed'")
        .get(id)
    if (
      !receipt ||
      current.before.identity !== receipt.stagedIdentity ||
      current.before.sha256 !== sha256 ||
      current.parentIdentity !== parentIdentity ||
      !isDeepStrictEqual(current.index, approvedIndex)
    )
      throw new DesktopError("conflict")
    return complete(current)
  }

  function discard(expected: number) {
    guard(expected)
    if (!key.revision) throw new DesktopError("stale")
    drafts.complete(key)
  }

  return { view, draft, text, save, discard }
}
