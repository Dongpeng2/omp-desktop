import { execFileSync } from "node:child_process"

const presentation = [
  /^(?:README|docs\/.+)\.md$/,
  /^docs\/(?:design|work-log)\/assets\/[^/]+\.png$/,
  /^src\/renderer\/(?:Palette|Panels|SessionList|SettingsDialog|Timeline|ToolActivity|Usage)(?:\.test)?\.tsx$/,
  /^src\/renderer\/(?:panels|preferences|session-list|timeline|tool-activity|usage)\.css$/,
  /^tests\/e2e\/(?:settings|workspace)\.spec\.ts$/,
]

// --no-renames makes the old path a deletion. -z keeps filenames separate from metadata.
export function quickChanges(raw) {
  const fields = raw.split("\0")
  if (fields.pop() !== "" || !fields.length || fields.length % 2) return false
  for (let i = 0; i < fields.length; i += 2) {
    if (!/^:(?:000000|100644) 100644 [0-9a-f]+ [0-9a-f]+ [AM]$/.test(fields[i])) return false
    if (!presentation.some((pattern) => pattern.test(fields[i + 1]))) return false
  }
  return true
}

if (import.meta.main) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd()
  const parents = git("show", "-s", "--format=%P", "HEAD")
  const expected = `${process.env.BASE_SHA} ${process.env.HEAD_SHA}`
  if (
    parents === expected &&
    quickChanges(git("diff", "--raw", "-z", "--no-renames", "HEAD^1", "HEAD"))
  )
    console.log("quick")
}
