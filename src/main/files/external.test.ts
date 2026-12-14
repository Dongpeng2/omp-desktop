import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { renameSync, symlinkSync } from "node:fs"
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { DesktopError } from "../ipc"
import { inspectEditor, openEditor } from "./external"

// The private GUI-subsystem probe never opens a window or reads the document.
const probe = `
#include <windows.h>
#include <stdio.h>
#include <wchar.h>
int wmain(int argc, wchar_t **argv) {
  wchar_t cwd[32768];
  if (!GetCurrentDirectoryW(32768, cwd)) return 1;
  FILE *out = _wfopen(L"REPORT", L"wb");
  if (!out) return 1;
  for (int i = 0; i < argc; ++i) fwrite(argv[i], sizeof(wchar_t), wcslen(argv[i])+1, out);
  fwrite(cwd, sizeof(wchar_t), wcslen(cwd)+1, out);
  const wchar_t *keys[] = {L"PATH", L"SystemRoot", L"APPDATA", L"OMP_TEST_CANARY", L"NODE_OPTIONS", L"NODE_V8_COVERAGE"};
  for (size_t i = 0; i < sizeof(keys)/sizeof(*keys); ++i) {
    wchar_t *s = _wgetenv(keys[i]);
    if (!s) s = L"";
    fwrite(s, sizeof(wchar_t), wcslen(s)+1, out);
  }
  return fclose(out);
}`

describe.runIf(process.platform === "win32")("explicit external editor", () => {
  let dir: string
  let exe: string
  let file: string
  let report: string

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "editor test ")))
    exe = join(dir, "Local Editor.exe")
    file = join(dir, "-한 글 & %OMP_TEST_CANARY% $(echo).txt")
    report = join(dir, "argv.bin")
    await writeFile(file, "selected")
    execFileSync("gcc", ["-municode", "-mwindows", "-x", "c", "-", "-o", exe], {
      cwd: dir,
      input: probe.replace('"REPORT"', () => JSON.stringify(report)),
      windowsHide: true,
      timeout: 5000,
    })
  })
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  it("refuses scripts, command templates, interpreters and non-application images", async () => {
    const image = await readFile(exe)
    for (const name of [
      "probe.cmd",
      "probe.bat",
      "probe.ps1",
      "probe.lnk",
      "cmd.exe",
      "PwSh.exe",
      "wscript.exe",
      "explorer.exe",
    ]) {
      const path = join(dir, name)
      await writeFile(path, image)
      await expect(inspectEditor(path)).rejects.toBeInstanceOf(DesktopError)
    }
    for (const path of ["Local Editor.exe", `${exe} --file %1`, `${exe}:stream.exe`]) {
      await expect(inspectEditor(path)).rejects.toBeInstanceOf(DesktopError)
    }
    const invalid = join(dir, "bad.exe")
    await writeFile(invalid, "MZ not a program")
    await expect(inspectEditor(invalid)).rejects.toMatchObject({ code: "unsupported" })
    const pe = image.readUInt32LE(0x3c)
    image.writeUInt16LE(3, pe + 92) // console host
    await writeFile(invalid, image)
    await expect(inspectEditor(invalid)).rejects.toMatchObject({ code: "unsupported" })
    image.writeUInt16LE(2, pe + 92)
    image.writeUInt16LE(image.readUInt16LE(pe + 22) | 0x2000, pe + 22) // DLL
    await writeFile(invalid, image)
    await expect(inspectEditor(invalid)).rejects.toMatchObject({ code: "unsupported" })
  })

  it("binds approval to both file identity and digest, even across a same-byte replacement", async () => {
    const path = join(dir, "Approved.exe")
    await copyFile(exe, path)
    const editor = await inspectEditor(path)
    expect(editor.sha256).toBe(
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
    )
    const stale = { code: "stale" }
    await expect(
      openEditor({ ...editor, sha256: "0".repeat(64) }, file, () => {}),
    ).rejects.toMatchObject(stale)
    await rename(path, join(dir, "previous.exe"))
    await copyFile(exe, path)
    await expect(openEditor(editor, file, () => {})).rejects.toMatchObject(stale)
    await writeFile(path, "replaced")
    await expect(openEditor(editor, file, () => {})).rejects.toMatchObject(stale)
  })

  it("rejects links, withdrawn approval and last-moment path changes before dispatch", async () => {
    const work = join(dir, "work")
    const moved = join(dir, "moved")
    const selected = join(work, "selected.txt")
    await mkdir(work)
    await writeFile(selected, "original")
    const editor = await inspectEditor(exe)
    await expect(
      openEditor(editor, selected, () => {
        throw new DesktopError("cancelled")
      }),
    ).rejects.toMatchObject({ code: "cancelled" })
    await expect(
      openEditor(editor, selected, () => {
        renameSync(work, moved)
        symlinkSync(moved, work, "junction")
      }),
    ).rejects.toMatchObject({ code: "denied" })
    await copyFile(exe, join(moved, "via.exe"))
    await expect(inspectEditor(join(work, "via.exe"))).rejects.toMatchObject({ code: "denied" })
    const alias = join(dir, "alias.exe")
    await link(join(moved, "via.exe"), alias)
    await expect(inspectEditor(alias)).rejects.toMatchObject({ code: "denied" })
    const path = join(dir, "switch.exe")
    const next = join(dir, "next.exe")
    await copyFile(exe, path)
    await copyFile(exe, next)
    const approved = await inspectEditor(path)
    await expect(openEditor(approved, file, () => renameSync(next, path))).rejects.toMatchObject({
      code: "stale",
    })
  })

  it("passes just one literal path from System32, without parent hooks or PATH", async () => {
    const root = await realpath("\\\\?\\GLOBALROOT\\SystemRoot")
    const cwd = join(root, "System32")
    const editor = await inspectEditor(exe)
    try {
      for (const key of [
        "PATH",
        "SystemRoot",
        "APPDATA",
        "LOCALAPPDATA",
        "USERPROFILE",
        "TEMP",
        "TMP",
        "NODE_V8_COVERAGE",
      ]) {
        vi.stubEnv(key, dir)
      }
      vi.stubEnv("OMP_TEST_CANARY", "expanded")
      vi.stubEnv("NODE_OPTIONS", "--require=local")
      await openEditor(editor, file, () => {})
      await expect
        .poll(async () => (await readFile(report, "utf16le")).split("\0"), { timeout: 3000 })
        .toEqual([exe, file, cwd, cwd, root, dir, "", "", "", ""])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
