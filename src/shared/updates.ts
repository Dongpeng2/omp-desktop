import { z } from "zod"
import { operation } from "./ipc"
import { settingsSchema } from "./settings"

const empty = z.strictObject({})
const channel = settingsSchema.shape.updateChannel
export type Channel = z.infer<typeof channel>
export const binaryTarget = z.enum(["Installed", "Portable"])
export type BinaryTarget = z.infer<typeof binaryTarget>
export const githubLogin = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/)
export const updateAccount = z.strictObject({ login: githubLogin, source: z.enum(["gh", "token"]) })
export type UpdateAccount = z.infer<typeof updateAccount>
const version = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/)
  .max(96)
const checkedAt = z.int().nonnegative().optional()
const proposal = z.strictObject({
  id: z.uuid(),
  version,
  notes: z.string().max(65_536),
  size: z.int().positive(),
})
const desktopProposal = proposal.extend({ channel })
export type DesktopProposal = z.infer<typeof desktopProposal>
const ompProposal = proposal.extend({ source: z.enum(["managed", "existing"]), current: version })
export type OmpProposal = z.infer<typeof ompProposal>
const omp = z.strictObject({
  state: z.enum(["unselected", "checking", "current", "available", "failed"]),
  checkedAt,
  offer: ompProposal.optional(),
})
export type OmpUpdate = z.infer<typeof omp>
const desktop = z.strictObject({
  state: z.enum([
    "unselected",
    "checking",
    "current",
    "available",
    "failed",
    "credentials",
    "denied",
    "unverified",
    "downloading",
    "deferred",
    "changed",
    "interrupted",
  ]),
  current: version,
  target: binaryTarget.optional(),
  channel,
  checkedAt,
  account: updateAccount.optional(),
  offer: desktopProposal.optional(),
})
export type DesktopUpdate = z.infer<typeof desktop>

export function updateFailure(code: unknown, review: boolean) {
  if (code === "disconnected") return "credentials"
  if (code === "denied") return "denied"
  if (code === "unsupported" || code === "conflict") return "unverified"
  if (code === "stale") return "changed"
  if (code === "busy") return "deferred"
  return review ? "interrupted" : "failed"
}

export const updateSnapshot = z.strictObject({
  revision: z.int().nonnegative(),
  desktop,
  omp,
  recovered: z.boolean().optional(),
})
export type UpdateSnapshot = z.infer<typeof updateSnapshot>
export const updatesChanged = "desktopUpdate:changed"
export const desktopUpdateApi = {
  state: operation("desktopUpdate:state", empty, updateSnapshot),
  check: operation("desktopUpdate:check", empty, updateSnapshot),
  accounts: operation("desktopUpdate:accounts", empty, z.array(githubLogin).max(100)),
  select: operation("desktopUpdate:select", z.strictObject({ login: githubLogin }), updateSnapshot),
  login: operation("desktopUpdate:login", empty, updateSnapshot),
  issue: operation("desktopUpdate:issue", empty, empty),
  disconnect: operation("desktopUpdate:disconnect", empty, updateSnapshot),
  update: operation(
    "desktopUpdate:update",
    z.strictObject({ releaseId: z.uuid() }),
    updateSnapshot,
  ),
}
