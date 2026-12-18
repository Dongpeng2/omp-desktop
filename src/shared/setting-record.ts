import type { SettingVersion } from "./runtime-api"
import { type SettingDefinition, settings } from "./settings-definitions"

// config/settings.ts 19.6.0:3198–4236, 19.6.1:3389–4427과 두 판의 이전 함수
// (492·499행부터). 옛 키가 영향을 주는 상위 묶음 전체를 제외한다.
const migrated = new Set([
  "advisor",
  "claudeResets",
  "codexResets",
  "collapseChangelog",
  "compaction",
  "computer",
  "dev",
  "display",
  "doubleEscapeAction",
  "edit",
  "encourageEdits",
  "exa",
  "fastModeScope",
  "features",
  "find",
  "glob",
  "grep",
  "hindsight",
  "images",
  "inlineToolDescriptors",
  "inspect_image",
  "isolation",
  "lastChangelogVersion",
  "mcp",
  "memories",
  "memory",
  "mnemopi",
  "mnemosyne",
  "modelRoles",
  "power",
  "providers",
  "queueMode",
  "readHashLines",
  "retry",
  "search",
  "secrets",
  "serviceTier",
  "serviceTierAdvisor",
  "serviceTierSubagent",
  "snapcompact",
  "speech",
  "spelling",
  "startup",
  "statusLine",
  "steeringMode",
  "stt",
  "task",
  "theme",
  "tier",
  "todo",
  "tools",
  "tts",
])
const summary = new Set([
  "colorBlindMode",
  "tui.scrollbar",
  "model.loopGuard.checkAssistantContent",
  "symbolPreset",
])
const readable = new Map<string, SettingDefinition>()
for (const row of settings) {
  if (
    !row.secret &&
    row.evidence !== "runtime" &&
    !row.unlistedValues &&
    !summary.has(row.id) &&
    !migrated.has(row.id.split(".", 1)[0] ?? "") &&
    (row.type === "boolean" ||
      ((row.type === "enum" || row.type === "number") &&
        row.choices?.length &&
        row.choices.length <= 100))
  )
    readable.set(row.id, row)
}

export function recordDefinition(id: string, version?: SettingVersion) {
  const row = readable.get(id)
  if (version && row?.only && row.only !== version) return
  return row
}
