import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import type { safeStorage } from "electron"
import { z } from "zod"
import { DesktopError } from "../ipc"
import { draftHeaderLimit } from "./draft-encryption"

const draftKey = z.strictObject({
  draftId: z.string(),
  workspaceId: z.string(),
  rootIdentity: z.string(),
  relativePath: z.string(),
  version: z.string(),
  revision: z.int().positive(),
})
const content = z.strictObject({
  original: z.string(),
  edited: z.string(),
  bom: z.boolean(),
  generation: z.string(),
})
const purpose = "omp-desktop-editor-draft"
const envelope = z.strictObject({ purpose: z.literal(purpose), key: draftKey, body: content })
export type DraftKey = z.infer<typeof draftKey>
export type EditorContent = z.infer<typeof content>

type Encryption = Pick<
  typeof safeStorage,
  "isEncryptionAvailable" | "encryptString" | "decryptString"
> & { prepare?(record: Uint8Array | undefined, editing: boolean): Promise<void> }

const match = `draftId = $draftId AND workspaceId = $workspaceId AND rootIdentity = $rootIdentity
  AND relativePath = $relativePath AND version = $version AND revision = $revision`

export class EditorDrafts {
  constructor(
    private readonly db: DatabaseSync,
    private readonly storage: Encryption,
  ) {}

  list(workspaceId: string, rootIdentity: string): DraftKey[] {
    return this.db
      .prepare(`SELECT draftId, workspaceId, rootIdentity, relativePath, version, revision
        FROM editorDrafts WHERE workspaceId = ? AND rootIdentity = ? ORDER BY updatedAt DESC, draftId`)
      .all(workspaceId, rootIdentity)
      .map((row) => {
        const parsed = draftKey.safeParse(row)
        if (!parsed.success) throw new DesktopError("io")
        return parsed.data
      })
  }

  async prepare(key?: DraftKey, retained?: Uint8Array) {
    if (!this.storage.prepare) return
    if (retained) return this.storage.prepare(retained, false)
    if (!key) return this.storage.prepare(undefined, true)
    const select = this.db.prepare(
      `SELECT substr(ciphertext,1,?) AS header FROM editorDrafts WHERE ${match}`,
    )
    const header = select.get(key, draftHeaderLimit)?.header
    if (!(header instanceof Uint8Array)) throw new DesktopError("stale")
    await this.storage.prepare(header, true)
    if (!isDeepStrictEqual(select.get(key, draftHeaderLimit)?.header, header))
      throw new DesktopError("stale")
  }

  private current(key: DraftKey) {
    const row = this.db.prepare(`SELECT ciphertext FROM editorDrafts WHERE ${match}`).get(key)
    if (!row) throw new DesktopError("stale")
    const bytes = row.ciphertext
    if (!(bytes instanceof Uint8Array)) throw new DesktopError("io")
    try {
      if (process.platform !== "win32" || !this.storage.isEncryptionAvailable())
        throw new DesktopError("disconnected")
      const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
      const data = envelope.parse(JSON.parse(this.storage.decryptString(buffer)))
      if (!isDeepStrictEqual(data.key, key)) throw new DesktopError("disconnected")
      return { body: data.body, bytes }
    } catch {
      throw new DesktopError("disconnected")
    }
  }

  private protect(key: DraftKey, body: EditorContent) {
    const parsed = envelope.safeParse({ purpose, key, body })
    if (!parsed.success) throw new DesktopError("invalid")
    try {
      if (process.platform !== "win32" || !this.storage.isEncryptionAvailable())
        throw new DesktopError("disconnected")
      const text = JSON.stringify(parsed.data)
      const bytes = this.storage.encryptString(text)
      if (!bytes.length || bytes.includes(purpose) || this.storage.decryptString(bytes) !== text)
        throw new DesktopError("disconnected")
      return bytes
    } catch {
      throw new DesktopError("disconnected")
    }
  }

  read(key: DraftKey): EditorContent {
    return this.current(key).body
  }

  guard(key: DraftKey): void {
    this.current(key)
  }

  dirty(rootIdentity: string, relativePath: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM editorDrafts WHERE rootIdentity = ? AND pathKey = ?")
      .get(rootIdentity, relativePath.toUpperCase())
  }

  save(key: DraftKey, body: EditorContent): DraftKey {
    const prior = key.revision === 0 ? undefined : this.current(key)
    if (
      prior &&
      (prior.body.original !== body.original ||
        prior.body.bom !== body.bom ||
        prior.body.generation !== body.generation)
    )
      throw new DesktopError("stale")
    const next = { ...key, revision: key.revision + 1 }
    if (!Number.isSafeInteger(next.revision)) throw new DesktopError("io")
    const ciphertext = this.protect(next, body)
    if (!prior) {
      const result = this.db
        .prepare(`INSERT INTO editorDrafts(draftId, workspaceId, rootIdentity, relativePath, pathKey,
          version, revision, ciphertext, updatedAt) VALUES($draftId, $workspaceId, $rootIdentity,
          $relativePath, ?, $version, $revision, ?, ?) ON CONFLICT DO NOTHING`)
        .run(next, key.relativePath.toUpperCase(), ciphertext, Date.now())
      if (!result.changes) throw new DesktopError("conflict")
    } else {
      const result = this.db
        .prepare(`UPDATE editorDrafts SET revision = revision + 1, ciphertext = ?, updatedAt = ?
          WHERE ${match} AND ciphertext = ?`)
        .run(key, ciphertext, Date.now(), prior.bytes)
      if (!result.changes) throw new DesktopError("stale")
    }
    return next
  }

  complete(key: DraftKey): void {
    const { bytes } = this.current(key)
    const result = this.db
      .prepare(`DELETE FROM editorDrafts WHERE ${match} AND ciphertext = ?`)
      .run(key, bytes)
    if (!result.changes) throw new DesktopError("stale")
  }
}
