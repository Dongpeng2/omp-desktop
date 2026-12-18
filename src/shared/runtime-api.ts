import { z } from "zod"
import { operation } from "./ipc"
import { approvalMode, connectionState, projectSchema } from "./runtime"
import { recordDefinition } from "./setting-record"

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

export function managementReason(
  reason: NonNullable<RuntimeStatus["current"]>["management"],
  ko: boolean,
) {
  if (reason === "noModels")
    return ko
      ? "관리 전용 · 사용할 수 있는 모델 후보가 없습니다."
      : "Management only. No models are available."
  if (reason === "startupFailed")
    return ko
      ? "관리 전용 · 기본 연결을 시작하지 못했습니다."
      : "Management only. Normal startup failed."
  return ko ? "관리 전용" : "Management only"
}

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
export const settingVersion = z.enum(["19.6.0", "19.6.1"])
export type SettingVersion = z.infer<typeof settingVersion>

const unconfirmed = z.enum(["absent", "unset", "unknown"])
const recordedFlag = z.union([z.boolean(), unconfirmed])
export const booleanPreviewKeys = [
  "colorBlindMode",
  "tui.scrollbar",
  "model.loopGuard.checkAssistantContent",
] as const
export const symbolPresets = ["unicode", "nerd", "ascii"] as const
const preset = z.enum(symbolPresets)
const recordedFile = z.strictObject({
  colorBlindMode: recordedFlag,
  "tui.scrollbar": recordedFlag,
  "model.loopGuard.checkAssistantContent": recordedFlag,
  symbolPreset: z.union([preset, unconfirmed]),
})
const records = z.strictObject({ global: recordedFile, project: recordedFile })
export type RecordedSettings = z.infer<typeof records>

const settingId = z
  .string()
  .max(100)
  .regex(/^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/)
  .refine(
    (id) =>
      !id
        .split(".")
        .some((part) => part === "constructor" || part === "prototype" || part === "__proto__") &&
      !!recordDefinition(id),
  )
const recordValue = z.union([recordedFlag, z.int().min(0).max(99), z.literal("outside")])
export const singleRecord = z
  .strictObject({ id: settingId, global: recordValue, project: recordValue })
  .refine((record) => {
    const row = recordDefinition(record.id)
    if (!row) return false
    function valid(value: z.infer<typeof recordValue>) {
      if (value === "outside") return row?.type === "number"
      if (typeof value === "string") return true
      return row?.type === "boolean"
        ? typeof value === "boolean"
        : typeof value === "number" && value < (row?.choices?.length ?? 0)
    }
    return valid(record.global) && valid(record.project)
  })
export type SettingRecord = z.infer<typeof singleRecord>

const changeFlag = z.strictObject({ id: z.enum(booleanPreviewKeys), value: z.boolean().nullable() })
const changePreset = z.strictObject({ id: z.literal("symbolPreset"), value: preset.nullable() })
export type SettingChange = z.infer<typeof changeFlag> | z.infer<typeof changePreset>
const previewTarget = { candidateId: z.uuid(), projectId: z.uuid(), workspaceId: z.uuid() }
const comparedFlag = z.union([z.boolean(), z.literal("unset")])
const comparedPreset = z.union([preset, z.literal("unset")])
const comparison = z.discriminatedUnion("id", [
  z.strictObject({
    id: changeFlag.shape.id,
    before: comparedFlag,
    after: comparedFlag,
    changed: z.boolean(),
    project: recordedFlag,
  }),
  z.strictObject({
    id: changePreset.shape.id,
    before: comparedPreset,
    after: comparedPreset,
    changed: z.boolean(),
    project: recordedFile.shape.symbolPreset,
  }),
])
export type SettingComparison = z.infer<typeof comparison>

export const runtimeApi = {
  settingRecord: operation(
    "runtime:settingRecord",
    z.strictObject({
      candidateId: z.uuid(),
      projectId: z.uuid(),
      workspaceId: z.uuid(),
      id: settingId,
    }),
    singleRecord,
  ),
  previewSetting: operation(
    "runtime:previewSetting",
    z.discriminatedUnion("id", [
      changeFlag.extend(previewTarget),
      changePreset.extend(previewTarget),
    ]),
    comparison,
  ),
  recordedSettings: operation(
    "runtime:recordedSettings",
    z.strictObject({ candidateId: z.uuid(), projectId: z.uuid(), workspaceId: z.uuid() }),
    records,
  ),
  settingsSource: operation(
    "runtime:settingsSource",
    z.strictObject({ candidateId: z.uuid() }),
    z.strictObject({ version: settingVersion }),
  ),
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
