import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

// The private GUI-subsystem probe never opens a window or reads the document.
const probe = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
class Editor {
  static void Main() {
    var fields = new List<string>(Environment.GetCommandLineArgs()) { Environment.CurrentDirectory };
    foreach (string key in new[] { "PATH", "SystemRoot", "APPDATA", "OMP_TEST_CANARY", "NODE_OPTIONS", "NODE_V8_COVERAGE" })
      fields.Add(Environment.GetEnvironmentVariable(key));
    File.WriteAllBytes(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "argv.bin"),
      Encoding.Unicode.GetBytes(string.Join("\0", fields) + "\0"));
  }
}`

export function editorProbe(dir: string) {
  const exe = join(dir, "Local Editor.exe")
  const report = join(dir, "argv.bin")
  const SystemRoot = String(process.env.SystemRoot)
  writeFileSync(join(dir, "Editor.cs"), probe)
  execFileSync(
    join(SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    ["/nologo", "/noconfig", "/target:winexe", "/platform:x64", `/out:${exe}`, "Editor.cs"],
    { cwd: dir, env: { SystemRoot, TEMP: dir, TMP: dir }, windowsHide: true, timeout: 10_000 },
  )
  return { exe, report }
}
