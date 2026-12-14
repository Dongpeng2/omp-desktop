import { createHash, hash } from "node:crypto"
import { z } from "zod"
import { DesktopError } from "../ipc"
import { journal, type Original, parseRow, readOriginal, check as verify } from "../omp/original"
import { measure } from "./entry"
import type { Cursor, Scan } from "./measurement"

const timestamp = z.iso.datetime()
const runtime = z.object({ version: z.enum(["19.6.0", "19.6.1"]) })
// 원본 전체를 복제한 fork 외의 계보는 상속 범위를 확정할 수 없다.
const header = z.strictObject({
  type: z.literal("session"),
  version: z.literal(3),
  id: z.string(),
  timestamp,
  cwd: z.string(),
  additionalDirectories: z.tuple([]).optional(),
  parentSession: z.union([z.uuidv4(), z.uuidv7()]).optional(),
  forkTrigger: z.literal("fork").optional(),
  forkBaseline: z
    .strictObject({ own: z.number().nonnegative(), subagents: z.number().nonnegative() })
    .optional(),
  providerPromptCacheKey: z.string().optional(),
})

function parentOf(bytes: Buffer, saved: Original, cwd: string) {
  const h = header.safeParse(parseRow(bytes)).data
  verify(h && h.id === saved.ompSessionId && h.cwd === cwd)
  if (!h.parentSession) {
    verify(!h.forkTrigger && !h.forkBaseline && h.providerPromptCacheKey === undefined)
    return
  }
  verify(h.forkTrigger === "fork" && h.parentSession.toLowerCase() !== h.id.toLowerCase())
  return h.parentSession
}

export async function scan(
  saved: Original,
  cwd: string,
  agent: string,
  previous: Cursor | undefined,
  check: () => void,
): Promise<Scan> {
  check()
  const entries: Scan["entries"] = []
  const prefix = createHash("sha256").update(saved.storeKey).update("\0")
  let offset = 0
  let verified = previous === undefined
  let parentSession: string | undefined

  function visit(bytes: Buffer, at: number, row?: Record<string, unknown>) {
    prefix.update(bytes)
    offset = at + bytes.length
    if (previous?.offset === offset) {
      verify(prefix.copy().digest("hex") === previous.hash)
      verified = true
    }
    if (!row) {
      verify(at === 256)
      parentSession = parentOf(bytes, saved, cwd)
      return
    }
    if (
      entries.length >= 32_768 ||
      (row.runtime !== undefined && !runtime.safeParse(row.runtime).success)
    )
      throw new DesktopError("unsupported")
    verify(typeof row.id === "string")
    const rowHash = hash("sha256", bytes)
    const measurement = measure(row, rowHash)
    if (!measurement) {
      verify(/^[^\p{C}\p{Z}]+$/u.test(row.id) && timestamp.safeParse(row.timestamp).success)
      if (row.type === "custom") verify(typeof row.customType === "string" && row.customType)
    }
    const identity = hash("sha256", row.id)
    if (measurement) entries.push({ identity, rowHash, measurement })
    else if (row.type === "custom" && row.customType === "session_activation")
      entries.push({ identity, rowHash, activation: true })
    else entries.push({ identity, rowHash })
  }

  await readOriginal(
    saved,
    cwd,
    agent,
    async (handle, size) => {
      check()
      await journal(handle, size, saved.storeKey, previous?.offset, undefined, undefined, {
        check,
        visit,
      })
      check()
    },
    check,
  )
  check()
  verify(verified)
  return { parentSession, cursor: { offset, hash: prefix.digest("hex") }, entries }
}
