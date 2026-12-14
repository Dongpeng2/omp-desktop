import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { inspectRoot, within } from "./paths"

function folders() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-path-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, "실제 Root")
  mkdirSync(root)
  return { dir, root }
}

test("R02-AC5 · R03-AC1 정션은 실제 폴더로 식별하되 같은 경로의 교체는 구별한다", () => {
  const { dir, root } = folders()
  const alias = join(dir, "alias")
  symlinkSync(root, alias, "junction")
  const original = inspectRoot(root)
  expect(original.displayPath).toMatch(/실제 Root$/)
  expect(inspectRoot(alias)).toEqual(original)
  if (process.platform === "win32")
    expect(inspectRoot(root.toUpperCase()).rootKey).toBe(original.rootKey)
  renameSync(root, join(dir, "old"))
  mkdirSync(root)
  const replacement = inspectRoot(alias)
  expect(replacement.rootKey).toBe(original.rootKey)
  expect(replacement.identity).not.toBe(original.identity)
})

test("R02-AC5 상대·장치·스트림 경로는 신뢰 후보로 쓰지 않는다", () => {
  const { root } = folders()
  for (const path of [
    relative(process.cwd(), root),
    `\\\\?\\${root}`,
    `${root}:x`,
    `${root}\\NUL.txt`,
  ]) {
    expect(() => inspectRoot(path)).toThrow("invalid")
  }
  expect(() => inspectRoot(join(root, "missing"))).toThrow("io")
})

test("R02-AC5 루트 기준으로 실제 존재하는 파일·폴더만 연다", () => {
  const { root } = folders()
  const base = inspectRoot(root).displayPath
  const folder = join(base, "한글")
  const file = join(folder, "보고서.txt")
  mkdirSync(folder)
  writeFileSync(file, "")
  expect(within(base, "")).toBe(base)
  expect(within(base, "한글")).toBe(folder)
  expect(within(base, "한글/보고서.txt")).toBe(file)
  expect(() => within(base, "한글/missing")).toThrow("io")
  for (const path of [
    file,
    "/한글",
    "..\\outside",
    "한글/../한글",
    "한글\\.. \\한글",
    "C:relative",
    "\\\\server\\share",
    "\\\\?\\C:\\file",
    "\\\\.\\pipe\\x",
    "NUL",
    "COM1 .txt",
    "lpt²",
    "CONOUT$",
    "한글/보고서.txt:stream",
    "한글/보고서.txt.",
    "한글/보고서.txt ",
    "한글/\0",
  ]) {
    expect(() => within(base, path)).toThrow("invalid")
  }
})

test("R02-AC5 다시 여는 경로의 정션·하드 링크 및 루트 교체를 차단한다", () => {
  const { root } = folders()
  const base = inspectRoot(root).displayPath
  const outside = `${base}-other`
  mkdirSync(outside)
  writeFileSync(join(outside, "data"), "")
  const folder = join(base, "folder")
  mkdirSync(folder)
  writeFileSync(join(folder, "data"), "")
  expect(within(base, "folder/data")).toBe(join(folder, "data"))
  renameSync(folder, join(base, "original"))
  symlinkSync(outside, folder, "junction")
  symlinkSync(join(base, "original"), join(base, "inside"), "junction")
  linkSync(join(outside, "data"), join(base, "linked"))
  for (const path of ["folder", "folder/data", "inside/data", "linked"]) {
    expect(() => within(base, path)).toThrow("denied")
  }
  renameSync(base, `${base}-old`)
  symlinkSync(outside, base, "junction")
  expect(() => within(base, "")).toThrow("denied")
})
