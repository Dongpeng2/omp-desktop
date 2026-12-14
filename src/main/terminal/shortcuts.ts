import { createHash, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { transaction } from "../database"
import { DesktopError } from "../ipc"

const uuid = z.uuid().lowercase()
const hidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u
// 명백한 인증 인수와 키 형식만 차단한다. 임의 셸 구문은 저장 전 사용자 확인이 필요하다.
const credential =
  /(?:pass(?:word|wd|phrase)?|secret|token|(?:api|access|private)[-_ ]?key|credentials?|authorization|bearer|cookie|auth)(?:\b|_)|(?:^|\s)(?:--user|-u)\b[^\n:]*:|:\/\/[^\s/]+@/i
const key = /\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA|eyJ)[\w.-]{12,}/

function field(limit: number) {
  // IPC와 동일하게 UTF-16 단위로 제한한다.
  return z
    .string()
    .refine(
      (value) =>
        value.length <= limit &&
        value.trim() !== "" &&
        !hidden.test(value) &&
        !credential.test(value) &&
        !key.test(value),
    )
}

const fields = z.strictObject({
  title: field(100),
  command: field(2048),
})
const shortcut = z.strictObject({
  id: uuid,
  ...fields.shape,
  revision: z.int().positive(),
})
export type Shortcut = z.infer<typeof shortcut>

export class Shortcuts {
  constructor(private readonly db: DatabaseSync) {}

  list(workspaceId: string): { revision: string; items: Shortcut[] } {
    if (!uuid.safeParse(workspaceId).success) throw new DesktopError("invalid")
    const items = this.db
      .prepare(`SELECT id, title, command, revision FROM terminalShortcuts
        WHERE workspaceId = ? ORDER BY id`)
      .all(workspaceId)
      .map((row) => {
        const parsed = shortcut.safeParse(row)
        if (!parsed.success) throw new DesktopError("io")
        return parsed.data
      })
    return { revision: createHash("sha256").update(JSON.stringify(items)).digest("hex"), items }
  }

  private current(workspaceId: string, revision: string) {
    const current = this.list(workspaceId)
    if (current.revision !== revision) throw new DesktopError("stale")
    return current.items
  }

  lookup(workspaceId: string, revision: string, id: string): Shortcut {
    const item = this.current(workspaceId, revision).find((item) => item.id === id)
    if (!item) throw new DesktopError("stale")
    return item
  }

  remove(workspaceId: string, revision: string, id: string): void {
    transaction(this.db, () => {
      this.lookup(workspaceId, revision, id)
      this.db
        .prepare("DELETE FROM terminalShortcuts WHERE workspaceId = ? AND id = ?")
        .run(workspaceId, id)
    })
  }

  save(workspaceId: string, revision: string, title: string, command: string, id?: string): void {
    if (!fields.safeParse({ title, command }).success) throw new DesktopError("invalid")
    transaction(this.db, () => {
      if (id !== undefined) {
        const item = this.lookup(workspaceId, revision, id)
        if (item.revision === Number.MAX_SAFE_INTEGER) throw new DesktopError("io")
        this.db
          .prepare(`UPDATE terminalShortcuts SET title = ?, command = ?, revision = revision + 1
            WHERE workspaceId = ? AND id = ?`)
          .run(title, command, workspaceId, id)
        return
      }
      this.current(workspaceId, revision)
      this.db
        .prepare(`INSERT INTO terminalShortcuts(id, workspaceId, title, command, revision)
          VALUES(?, ?, ?, ?, 1)`)
        .run(randomUUID(), workspaceId, title, command)
    })
  }
}
