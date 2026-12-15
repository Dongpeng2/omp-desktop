import { isDeepStrictEqual } from "node:util"
import { isMap, isScalar, type YAMLMap } from "yaml"
import { settings } from "../../shared/settings-definitions"
import { DesktopError } from "../ipc"
import { parseConfig } from "./profile"

// 19.6.0·19.6.1의 #migrateRawSettings에서 경로와 상위 맵을 이주하지 않는 항목만.
const allowed = ["colorBlindMode", "tui.scrollbar", "model.loopGuard.checkAssistantContent"]

function parse(bytes: Buffer) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024) throw new DesktopError("unsupported")
  return parseConfig(bytes, "config.yml", new Set())
}

function block(node: unknown, path: string) {
  if (!isMap(node) || node.flow) throw new DesktopError("unsupported")
  // 점이 든 키가 대상이나 상하위 경로를 따로 표현하면 중첩 키를 추가·해제할 수 없다.
  const prefix = `${path}.`
  for (const { key } of node.items) {
    if (!isScalar(key) || typeof key.value !== "string") throw new DesktopError("unsupported")
    if (
      key.value.includes(".") &&
      (prefix.startsWith(`${key.value}.`) || key.value.startsWith(prefix))
    )
      throw new DesktopError("unsupported")
  }
  return node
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
  if (!allowed.includes(id)) throw new DesktopError("unsupported")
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
  while (key.includes(".")) {
    const dot = key.indexOf(".")
    const child = parent.get(key.slice(0, dot), true)
    if (child === undefined && value === undefined) return bytes
    key = key.slice(dot + 1)
    parent = block(child, key)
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
