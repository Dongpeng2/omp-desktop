import { hash, randomUUID } from "node:crypto"
import { z } from "zod"
import type { GitLink } from "../../shared/changes"
import type { Version } from "./comparison"

const id = z.uuidv4().lowercase()
const identity = z.string().regex(/^\d+:[1-9]\d*$/)
const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
const mtime = z.string().regex(/^[1-9]\d{0,18}$/)
const file = z.strictObject({ identity, sha256 })
const approval = z.strictObject({
  id,
  action: z.enum(["stage", "unstage"]),
  rootIdentity: identity,
  adminIdentity: identity,
  scopeSha256: sha256,
  originalIdentity: identity,
  originalSha256: sha256,
  candidateSha256: sha256,
  mtime,
})
const pending = z.strictObject({
  id,
  o1Token: id,
  format: z.enum(["sha1", "sha256"]),
  oid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  admin: identity,
  objects: identity,
  fan: identity,
  approved: approval,
  work: file,
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("new"), packs: sha256.nullable() }),
    z.strictObject({
      kind: z.literal("loose"),
      stamp: z.string().regex(/^\d+(?::\d+){7}$/),
      sha256,
    }),
  ]),
  config: file,
  backup: z.strictObject({
    sha256,
    length: z
      .int()
      .min(0)
      .max(1024 * 1024),
  }),
  review: z.strictObject({
    projectId: z.uuid(),
    workspaceId: z.uuid(),
    path: z
      .string()
      .min(1)
      .max(32767)
      .refine((path) =>
        path
          .split("/")
          .every((part) => part && part !== "." && part !== ".." && !/[:\\]/.test(part)),
      ),
    proof: sha256,
  }),
})
const recorded = pending.extend({ receipt: file.extend({ mtime }) })
const metadata = approval.omit({ id: true }).strip()
type Pending = z.infer<typeof pending>
type Plan = z.infer<typeof metadata> & {
  link: GitLink
  path: string
  proof: string
  format: Pending["format"]
  oid: string | null
  desired: Version
  work: Pending["work"] | null
  object: (Pending["target"] & { fanIdentity: string | null }) | null
}

// 원문·비교 요청이 들어 있는 계획은 이 투영을 거쳐야만 시험 DB로 보낸다.
export function stagingRecord(
  plan: Plan,
  objects: string,
  config: z.infer<typeof file>,
  backup: string,
) {
  const state = plan.object
  return pending.parse({
    id: randomUUID(),
    o1Token: randomUUID(),
    format: plan.format,
    oid: plan.oid,
    admin: plan.adminIdentity,
    objects,
    fan: state?.fanIdentity,
    approved: { id: randomUUID(), ...metadata.parse(plan) },
    work: plan.work,
    target:
      state?.kind === "new"
        ? { kind: state.kind, packs: state.packs }
        : state && { kind: state.kind, stamp: state.stamp, sha256: state.sha256 },
    config: { identity: config.identity, sha256: config.sha256 },
    backup: { sha256: backup, length: plan.desired?.bytes.length },
    review: { ...plan.link, path: plan.path, proof: plan.proof },
  })
}

// 닫힌 스키마의 키 순서로 정규화한다. 재개봉 때 세션 범위는 불투명한 값이다.
export function stagingReceipt(input: unknown) {
  const result = recorded.safeParse(input)
  if (!result.success) return null
  const row = result.data
  return { row, binding: hash("sha256", JSON.stringify(row)) }
}
