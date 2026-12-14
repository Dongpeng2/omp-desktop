import { z } from "zod"
import { operation } from "./ipc"
import { approvalMode, connectionState, projectSchema } from "./runtime"

const empty = z.strictObject({})
const path = z.string().min(1).max(32767)
const version = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/)
  .max(64)
const installation = z.strictObject({
  candidateId: z.uuid(),
  path,
  source: z.enum(["managed", "existing"]),
  version: version.optional(),
})
const status = z.strictObject({
  state: connectionState,
  candidates: z.array(installation),
  current: installation
    .extend({
      version,
      protocol: z.int().positive(),
      management: z.enum(["noModels", "startupFailed"]).optional(),
    })
    .optional(),
})
export type RuntimeStatus = z.infer<typeof status>
const target = z.enum(["managed", "update"])
const offer = z.strictObject({
  releaseId: z.uuid(),
  version,
  target,
  path,
  notes: z.string().max(65536),
  size: z.int().positive(),
})
export type Offer = z.infer<typeof offer>
export const runtimeApi = {
  inspect: operation("runtime:inspect", empty, status),
  select: operation("runtime:select", z.strictObject({ candidateId: z.uuid().optional() }), status),
  check: operation(
    "runtime:check",
    z
      .strictObject({ target, noticeId: z.uuid().optional() })
      .refine(({ target, noticeId }) => target === "update" || noticeId === undefined),
    offer,
  ),
  install: operation("runtime:install", z.strictObject({ releaseId: z.uuid() }), status),
}

const selection = z.strictObject({
  projects: z.array(projectSchema),
  selectedProjectId: z.uuid().optional(),
  selectedSessionId: z.uuid().optional(),
  storageReadOnly: z.boolean(),
})
export type Selection = z.infer<typeof selection>
const project = z.strictObject({ projectId: z.uuid() })
const revision = z.int().positive()
export const projectApi = {
  list: operation("project:list", empty, selection),
  pick: operation(
    "project:pick",
    empty,
    z.strictObject({ candidateId: z.uuid(), displayPath: path }),
  ),
  trust: operation(
    "project:trust",
    z.strictObject({ candidateId: z.uuid(), decision: z.boolean() }),
    selection,
  ),
  select: operation("project:select", project, selection),
  revoke: operation("project:revoke", project.extend({ revision }), selection),
  permission: operation(
    "project:permission",
    project.extend({ revision, mode: approvalMode }),
    selection,
  ),
}

export const diagnosticsApi = operation(
  "app:diagnostics",
  z.union([
    z.strictObject({ action: z.literal("view") }),
    z.strictObject({ action: z.enum(["copy", "save"]), reportId: z.uuid() }),
  ]),
  z.strictObject({ reportId: z.uuid(), report: z.string().min(1).max(65536), saved: z.boolean() }),
)
