import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"

export const compiler = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`

export function run(file, args, cwd, timeout) {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", windowsHide: true, timeout })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
}

export function compile(cwd, file, args) {
  run(file, args, cwd, 30_000)
}
