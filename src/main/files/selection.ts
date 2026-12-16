import { DesktopError } from "../ipc"
import { excerpt } from "./codec"

export type TextRange = { start: number; end: number; expected: string }

export function selectedCode(path: string, raw: string, { start, end, expected }: TextRange) {
  const selection = excerpt(raw, start, end)
  if (selection.text.replace(/\r\n?/g, "\n") !== expected) throw new DesktopError("stale")
  return { path, ...selection }
}
