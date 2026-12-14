import { z } from "zod"
import { errorCode } from "./ipc"

export const approvalMode = z.enum(["always-ask", "always-ask-cached", "write", "yolo"])
export type ApprovalMode = z.infer<typeof approvalMode>
export const projectSchema = z.strictObject({
  projectId: z.uuid(),
  workspaceId: z.uuid(),
  name: z.string().max(512),
  displayPath: z.string().max(32767),
  trusted: z.boolean(),
  mode: approvalMode,
  revision: z.int().positive(),
})
export type Project = z.infer<typeof projectSchema>

export const areaSchema = z.enum(["runtime", "project", "storage", "settings", "chat"])
export type Area = z.infer<typeof areaSchema>
export const connectionState = z.enum([
  "checking",
  "ready",
  "management",
  "missing",
  "failed",
  "disconnected",
  "incompatible",
  "profile",
])
const version = z
  .string()
  .max(80)
  .regex(/^\d+\.\d+\.\d+(?:[-+.][a-z0-9.-]+)?$/i)
export const reportSchema = z.strictObject({
  desktop: version,
  omp: version.optional(),
  protocol: z.int().positive().optional(),
  state: connectionState,
  processes: z.array(
    z.strictObject({
      pid: z.int().positive(),
      cpu: z.number().min(0).max(100).optional(),
      memoryBytes: z.int().nonnegative().optional(),
    }),
  ),
  errors: z.array(z.strictObject({ at: z.int().nonnegative(), code: errorCode, area: areaSchema })),
})
export type Report = z.infer<typeof reportSchema>
