import { isDeepStrictEqual } from "node:util"
import { isMap, isScalar, type YAMLMap } from "yaml"
import { type BooleanChange, previewKeys, type SettingVersion } from "../../shared/runtime-api"
import { recordDefinition } from "../../shared/setting-record"
import { settings } from "../../shared/settings-definitions"
import { DesktopError } from "../ipc"
import {
  parseConfig,
  type Recorded,
  type RecordedFile,
  readProfile,
  readRecordedProfile,
} from "./profile"

function parse(bytes: Buffer) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024) throw new DesktopError("unsupported")
  return parseConfig(bytes, "config.yml", new Set())
}

function block(node: unknown, path: string) {
  if (!isMap(node) || node.flow) return
  // 점이 든 키가 대상이나 상하위 경로를 따로 표현하면 중첩 키를 추가·해제할 수 없다.
  const prefix = `${path}.`
  for (const { key } of node.items) {
    if (!isScalar(key) || typeof key.value !== "string") return
    if (
      key.value.includes(".") &&
      (prefix.startsWith(`${key.value}.`) || key.value.startsWith(prefix))
    )
      return
  }
  return node
}

function scalar(file: RecordedFile | undefined, path: string) {
  if (!file) return "absent"
  if (!file.doc.contents) return "unset"
  let node: unknown = file.doc.contents
  let key = path
  for (;;) {
    const parent = block(node, key)
    if (!parent) return "unknown"
    const dot = key.indexOf(".")
    node = parent.get(dot < 0 ? key : key.slice(0, dot), true)
    if (node === undefined) return "unset"
    if (dot < 0) break
    key = key.slice(dot + 1)
  }
  if (!isScalar(node) || !node.range) return "unknown"
  const { value, range } = node
  return { value, raw: file.text.slice(range[0], range[1]) }
}

function flag({ value, raw }: { value: unknown; raw: string }) {
  return typeof value === "boolean" && raw === String(value) ? value : ("unknown" as const)
}

export function readSettingRecord(
  cwd: string,
  expectedFingerprint: string,
  version: SettingVersion,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const row = recordDefinition(id, version)
  if (!row) throw new DesktopError("unsupported")
  const records = readRecordedProfile(cwd, expectedFingerprint, env, (file) => {
    const node = scalar(file, id)
    if (typeof node === "string") return node
    if (row.type === "boolean") return flag(node)
    const { value, raw } = node
    if (row.type === "number") {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
        String(value) !== raw ||
        raw.includes("e")
      )
        return "unknown" as const
      const index = row.choices?.findIndex(([option]) => option === raw) ?? -1
      return index >= 0 ? index : ("outside" as const)
    }
    if (typeof value !== "string") return "unknown" as const
    const plain =
      raw === value &&
      /^[a-z][a-z0-9_-]*$/i.test(raw) &&
      !/^(y|n|yes|no|on|off|true|false|null)$/i.test(raw)
    if (!plain && raw !== `'${value}'` && raw !== `"${value}"`) return "unknown" as const
    const index = row.choices?.findIndex(([option]) => option === value) ?? -1
    return index >= 0 ? index : ("unknown" as const)
  })
  return { id, ...records }
}

// 요약표와 쓰기 허용 목록은 개별 항목 판독과 무관하다.
type Status = "absent" | "unset" | "unknown"
type Preset = "unicode" | "nerd" | "ascii"

function projectSettings(file: RecordedFile | undefined) {
  function read(path: "symbolPreset"): Preset | Status
  function read(
    path: "colorBlindMode" | "tui.scrollbar" | "model.loopGuard.checkAssistantContent",
  ): boolean | Status
  function read(path: string) {
    const node = scalar(file, path)
    if (typeof node === "string") return node
    if (path !== "symbolPreset") return flag(node)
    const { value, raw } = node
    if (value !== "unicode" && value !== "nerd" && value !== "ascii") return "unknown"
    return raw === value || raw === `'${value}'` || raw === `"${value}"` ? value : "unknown"
  }
  return {
    colorBlindMode: read("colorBlindMode"),
    "tui.scrollbar": read("tui.scrollbar"),
    "model.loopGuard.checkAssistantContent": read("model.loopGuard.checkAssistantContent"),
    symbolPreset: read("symbolPreset"),
  }
}

export function readRecordedSettings(
  cwd: string,
  expectedFingerprint: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  return readRecordedProfile(cwd, expectedFingerprint, env, projectSettings)
}

export function previewBoolean(
  cwd: string,
  fingerprint: string,
  { id, value }: BooleanChange,
  env: NodeJS.ProcessEnv = process.env,
) {
  const files: Recorded = {}
  if (readProfile(cwd, env, files).fingerprint !== fingerprint) throw new DesktopError("conflict")
  const before = projectSettings(files.global)[id]
  if (!files.global || before === "absent" || before === "unknown")
    throw new DesktopError("unsupported")
  const candidate = globalBooleanCandidate(files.global.bytes, id, value ?? undefined)
  const after = projectSettings(parse(candidate))[id]
  if (after === "absent" || after === "unknown" || after !== (value ?? "unset"))
    throw new DesktopError("unsupported")
  return {
    id,
    before,
    after,
    changed: before !== after,
    project: projectSettings(files.project)[id],
  }
}

function change(text: string, parent: YAMLMap, key: string, value: boolean | undefined) {
  const pair = parent.items.find((item) => isScalar(item.key) && item.key.value === key)
  if (!pair) {
    if (value === undefined) return
    if (!parent.range) throw new DesktopError("unsupported")
    const [first, end] = parent.range
    const indent = text.slice(text.lastIndexOf("\n", first - 1) + 1, first)
    if (!/^ *$/.test(indent) || text[end - 1] !== "\n") throw new DesktopError("unsupported")
    const eol = text[end - 2] === "\r" ? "\r\n" : "\n"
    return { start: end, end, replacement: `${indent}${key}: ${value}${eol}` }
  }

  const { key: field, value: node } = pair
  if (!isScalar(node) || !node.range || typeof node.value !== "boolean")
    throw new DesktopError("unsupported")
  const [start, end] = node.range
  if (text.slice(start, end) !== String(node.value)) throw new DesktopError("unsupported")
  if (value === node.value) return
  if (value !== undefined) return { start, end, replacement: String(value) }

  const line = text.lastIndexOf("\n", start - 1) + 1
  const newline = text.indexOf("\n", end)
  if (
    parent.items.length === 1 ||
    !isScalar(field) ||
    !field.range ||
    field.range[0] < line ||
    !/^ *$/.test(text.slice(line, field.range[0])) ||
    newline < 0 ||
    !/^[ \t]*\r?$/.test(text.slice(end, newline))
  )
    throw new DesktopError("unsupported")
  return { start: line, end: newline + 1, replacement: "" }
}

export function globalBooleanCandidate(
  bytes: Buffer,
  id: string,
  value: boolean | undefined,
): Buffer {
  if (!previewKeys.some((key) => key === id)) throw new DesktopError("unsupported")
  const row = settings.find((item) => item.id === id)
  if (
    row?.type !== "boolean" ||
    row.secret ||
    row.only ||
    row.condition ||
    row.evidence !== "static" ||
    (value !== undefined && typeof value !== "boolean")
  )
    throw new DesktopError("unsupported")

  const { text, doc } = parse(bytes)
  if (!text.endsWith("\n") || (text.includes("\r") && /\r(?!\n)|(?<!\r)\n/.test(text)))
    throw new DesktopError("unsupported")
  let key = id
  let parent = block(doc.contents, key)
  if (!parent) throw new DesktopError("unsupported")
  while (key.includes(".")) {
    const dot = key.indexOf(".")
    const child = parent.get(key.slice(0, dot), true)
    if (child === undefined && value === undefined) return bytes
    key = key.slice(dot + 1)
    parent = block(child, key)
    if (!parent) throw new DesktopError("unsupported")
  }
  const edit = change(text, parent, key, value)
  if (!edit) return bytes
  const { start, end, replacement } = edit

  // 끝에서 UTF-8 길이를 세면 디코더가 제거한 BOM까지 원본 바이트로 남는다.
  const after = bytes.length - Buffer.byteLength(text.slice(end))
  const before = after - Buffer.byteLength(text.slice(start, end))
  const next = Buffer.concat([
    bytes.subarray(0, before),
    Buffer.from(replacement),
    bytes.subarray(after),
  ])
  if (value === undefined) parent.delete(key)
  else parent.set(key, value)
  if (!isDeepStrictEqual(doc.toJS(), parse(next).doc.toJS())) throw new DesktopError("unsupported")
  return next
}
