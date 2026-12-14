import { execFileSync } from "node:child_process"
import { join } from "node:path"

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

export function editorProbe(dir: string) {
  const exe = join(dir, "Local Editor.exe")
  const report = join(dir, "argv.bin")
  execFileSync("gcc", ["-municode", "-mwindows", "-x", "c", "-", "-o", exe], {
    cwd: dir,
    input: probe.replace('"REPORT"', () => JSON.stringify(report)),
    windowsHide: true,
    timeout: 5000,
  })
  return { exe, report }
}
