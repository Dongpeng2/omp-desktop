import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import type { Consent } from "../../shared/consent"
import { retainedDraft } from "../../shared/files"
import { transaction } from "../database"
import { DesktopError } from "../ipc"
import type { DraftKey, EditorDrafts } from "./drafts"

const owners = ` FROM editorDrafts d JOIN workspaces w ON w.id=d.workspaceId
 JOIN projects p ON p.id=w.projectId`

// Do not read the file system, decrypt content, or send absolute paths while listing.
export function retained(db: DatabaseSync, cursor = "") {
  const items = db
    .prepare(`SELECT d.draftId,d.revision,d.relativePath,d.updatedAt,p.name AS project,
    (w.retiredAt IS NOT NULL OR p.retiredAt IS NOT NULL) AS retired
    ${owners} WHERE d.draftId>? ORDER BY d.draftId LIMIT 9`)
    .all(cursor)
  const more = items.length > 8
  if (more) items.pop()
  const page = items.map((row) => retainedDraft.parse({ ...row, retired: row.retired === 1 }))
  return { items: page, next: more ? page.at(-1)?.draftId : undefined }
}

const record = z.object({
  draftId: z.uuid(),
  revision: z.int().positive(),
  relativePath: z.string(),
  workspaceId: z.uuid(),
  version: z.string(),
  rootIdentity: z.string(),
  projectId: z.uuid(),
  displayPath: z.string(),
  updatedAt: z.int(),
  available: z.int(),
  ciphertext: z.instanceof(Uint8Array),
})

export async function reviewDraft(
  db: DatabaseSync,
  drafts: EditorDrafts,
  request: { draftId: string; revision: number },
  confirm: (prompt: Consent) => Promise<void>,
  ordinary: (target: DraftKey & { projectId: string }) => Promise<boolean>,
  ko = true,
) {
  const select =
    db.prepare(`SELECT d.*,p.id AS projectId,p.name,p.rootKey,p.displayPath AS projectPath,p.trustedIdentity,p.revision AS projectRevision,p.retiredAt AS projectRetired,
 w.kind,w.rootKey AS workspaceKey,w.displayPath,w.identity,w.repoKey,w.retiredAt,
 a.selectedProjectId,a.selectedSessionId,local.identity AS localIdentity,
 (w.retiredAt IS NULL AND p.retiredAt IS NULL AND w.identity=d.rootIdentity
  AND local.identity IS NOT NULL AND p.trustedIdentity=local.identity
  AND (w.kind='local' OR EXISTS (SELECT 1 FROM sessions s JOIN sessionIndex i ON i.sessionId=s.id
    WHERE s.workspaceId=w.id AND i.archivedAt IS NULL AND i.deletedAt IS NULL))) AS available
 ${owners} JOIN appState a ON a.id=1 LEFT JOIN workspaces local ON local.projectId=p.id AND local.kind='local' AND local.retiredAt IS NULL AND local.rootKey=p.rootKey AND local.displayPath=p.displayPath
 WHERE d.draftId=? AND d.revision=?`)
  const busy = db.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM openEditor) OR
   EXISTS (SELECT 1 FROM runs WHERE endedAt IS NULL) OR
   EXISTS (SELECT 1 FROM mutations WHERE state NOT IN ('completed','cancelled')) OR
   EXISTS (SELECT 1 FROM restores WHERE state NOT IN ('completed','cancelled'))`)
  function read() {
    if (busy.get()) throw new DesktopError("busy")
    const row = select.get(request.draftId, request.revision)
    if (!row) throw new DesktopError("stale")
    return row
  }
  const original = read()
  function current() {
    if (!isDeepStrictEqual(original, read())) throw new DesktopError("stale")
  }
  const {
    draftId,
    revision,
    workspaceId,
    version,
    relativePath,
    rootIdentity,
    projectId,
    displayPath,
    updatedAt,
    available,
    ciphertext,
  } = record.parse(original)
  const key = { draftId, revision, workspaceId, version, relativePath, rootIdentity }
  const file = { label: ko ? "파일" : "File", value: relativePath, code: true }
  const fields = [
    { label: ko ? "기록 당시 작업 위치" : "Recorded workspace", value: displayPath, code: true },
    file,
    {
      label: ko ? "보관 시각" : "Saved",
      value: new Date(updatedAt).toLocaleString(ko ? "ko-KR" : "en-US"),
    },
    { label: ko ? "편집본 번호" : "Draft ID", value: draftId, code: true },
  ]
  await confirm({
    title: ko ? "보관한 편집본을 확인할까요?" : "Review this saved draft?",
    fields,
    notice: ko
      ? "기록 당시의 위치입니다. 이 편집본을 해독하고 원래 위치에서 열 수 있는지 확인합니다. 디스크 파일을 바꾸지 않습니다."
      : "This location was recorded when you edited the file. Decrypt this draft and check whether the original can be opened. The file on disk will not change.",
    action: ko ? "확인" : "Review",
  })
  current()
  let text: string | undefined
  try {
    await drafts.prepare(key, ciphertext)
    current()
    text = drafts.read(key).edited
  } catch (error) {
    if (!(error instanceof DesktopError && error.code === "disconnected")) throw error
  }
  const usable = () => text !== undefined && available === 1 && ordinary({ ...key, projectId })
  if (await usable()) return "open" as const
  current()
  const warning =
    text === undefined
      ? ko
        ? "이 PC에서 편집본을 해독할 수 없습니다. 원래 PC와 Windows 사용자로 복구를 시도하세요."
        : "This draft cannot be decrypted here. Try the original PC and Windows account."
      : ko
        ? "원래 위치에서 열 수 없습니다. 필요한 내용은 지금 선택해 복사하세요. 디스크에는 저장되지 않습니다."
        : "The original cannot be opened. Select and copy anything you need. Nothing will be saved to disk."
  await confirm({
    title: ko ? "보관한 편집본" : "Saved draft",
    fields: [file],
    draftReview: { text },
    notice: warning,
    action: ko ? "폐기 검토로" : "Review discard",
  })
  current()
  await confirm({
    title: ko ? "이 편집본을 영구히 폐기할까요?" : "Permanently discard this draft?",
    fields,
    draftDiscard: true,
    destructive: true,
    notice:
      (text === undefined ? warning + " " : "") +
      (ko
        ? "이 편집본은 되살릴 수 없습니다. 디스크 파일은 그대로 둡니다."
        : "This draft cannot be recovered. The file on disk will not change."),
    action: ko ? "폐기" : "Discard",
  })
  current()
  if (await usable()) throw new DesktopError("stale")
  transaction(db, () => {
    current()
    const removed = db
      .prepare("DELETE FROM editorDrafts WHERE draftId=? AND revision=? AND ciphertext=?")
      .run(draftId, revision, ciphertext)
    if (removed.changes !== 1) throw new DesktopError("stale")
  })
  return "discarded" as const
}
