import { hash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"

const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
const identity = z.string().refine((value) => {
  const match = /^(0|[1-9]\d{0,9}):([1-9]\d{0,19})$/.exec(value)
  return (
    match && Number(match[1]) <= 0xffffffff && BigInt(match[2] as string) <= 0xffffffffffffffffn
  )
})
const mtime = z
  .string()
  .refine((value) => /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 0x7fffffffffffffffn)
const approval = z.strictObject({
  id: z.uuidv4().lowercase(),
  action: z.enum(["stage", "unstage"]),
  rootIdentity: identity,
  adminIdentity: identity,
  // 인덱스 외의 선택 범위·참조·작업 파일은 원문 대신 독립적으로 재확인한 해시로 묶는다.
  scopeSha256: sha256,
  originalIdentity: identity,
  originalSha256: sha256,
  candidateSha256: sha256,
  mtime,
})
const record = approval.extend({ lockIdentity: identity.nullable() })
type Intent = z.infer<typeof record>
const observation = z.strictObject({
  identity,
  mtime,
  bytes: z
    .instanceof(Buffer)
    .refine(
      ({ buffer, length }) =>
        buffer instanceof ArrayBuffer && length >= 32 && length < 16 * 1024 * 1024,
    ),
  lockIdentity: identity.nullable(),
})

function matches({ lockIdentity, ...row }: Intent, current: unknown) {
  const ids = [row.rootIdentity, row.adminIdentity, row.originalIdentity]
  if (lockIdentity !== null) ids.push(lockIdentity)
  const volume = row.rootIdentity.slice(0, row.rootIdentity.indexOf(":") + 1)
  return (
    new Set(ids).size === ids.length &&
    ids.every((id) => id.startsWith(volume)) &&
    row.originalSha256 !== row.candidateSha256 &&
    isDeepStrictEqual(current, { ...row, kind: "ordinary", status: "approved" })
  )
}

export function indexIntent(approved: unknown, current: unknown) {
  const result = approval.safeParse(approved)
  if (!result.success) return null
  const row = { ...result.data, lockIdentity: null }
  return matches(row, current) ? row : null
}

export function bindIndexLock(saved: unknown, current: unknown, lockIdentity: unknown) {
  const row = record.safeParse(saved)
  const lock = identity.safeParse(lockIdentity)
  if (!row.success || row.data.lockIdentity !== null || !lock.success) return null
  row.data.lockIdentity = lock.data
  return matches(row.data, current) ? row.data : null
}

type Confirmation = {
  index: "original" | "candidate" | "unverified"
  lock: "absent" | "unverified"
}

export function confirmIndexIntent(
  saved: unknown,
  current: unknown,
  observed: unknown,
): Confirmation {
  const row = record.safeParse(saved)
  const file = observation.safeParse(observed)
  const lock = file.data?.lockIdentity === null ? "absent" : "unverified"
  const unknown: Confirmation = { index: "unverified", lock }
  if (!row.success || !file.success || !matches(row.data, current)) return unknown
  const approved = row.data
  const { identity, bytes, mtime, lockIdentity } = file.data
  if (mtime !== approved.mtime || identity === lockIdentity) return unknown
  // 중단 뒤 같은 잠금 ID가 보여도 소유권은 입증되지 않는다.
  if (identity === approved.originalIdentity && hash("sha256", bytes) === approved.originalSha256)
    return { index: "original", lock }
  if (
    lock === "absent" &&
    identity === approved.lockIdentity &&
    hash("sha256", bytes) === approved.candidateSha256
  )
    return { index: "candidate", lock }
  return unknown
}
