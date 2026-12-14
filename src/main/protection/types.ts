import { z } from "zod"

const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
const identity = z.string().regex(/^\d+:\d+$/)
const name = z.string().min(1).max(32767)
export const entry = z.strictObject({ identity, sha256 })
export type Entry = z.infer<typeof entry>
export const fileRef = z.discriminatedUnion("exists", [
  z.strictObject({ exists: z.literal(false) }),
  entry.extend({
    exists: z.literal(true),
    mode: z.int().nonnegative(),
    size: z.int().nonnegative(),
  }),
])
export type FileRef = z.infer<typeof fileRef>
const relative = z.strictObject({ relativePath: name, parentIdentity: identity })
export const tree = z.strictObject({
  files: z.array(relative.extend({ file: fileRef })),
  directories: z.array(z.strictObject({ relativePath: name, identity })),
  excluded: z.array(
    relative.extend({
      identity: identity.nullable(),
      parentIdentity: identity.nullable(),
      reason: z.enum(["git", "repository", "link", "volume", "reserved", "special"]),
    }),
  ),
})
export type Tree = z.infer<typeof tree>
export const indexRef = z.discriminatedUnion("git", [
  z.strictObject({ git: z.literal(false) }),
  z.strictObject({
    git: z.literal(true),
    commonIdentity: identity,
    adminIdentity: identity,
    index: fileRef,
    entries: z.array(
      z.strictObject({
        relativePath: name,
        mode: z.string().regex(/^[0-7]{6}$/),
        oid: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
        stage: z.int().min(0).max(3),
        blob: sha256.optional(),
      }),
    ),
  }),
])
export type IndexRef = z.infer<typeof indexRef>
export type VersionStep = {
  id: string
  before: Buffer | null
  after: Buffer | null
  owned: boolean
}
export type Comparison = {
  file: boolean
  binary: boolean
  blocks: {
    id: string
    stepId: string
    eligible: boolean
    beforeLine: number
    afterLine: number
    before: string
    after: string
  }[]
}
