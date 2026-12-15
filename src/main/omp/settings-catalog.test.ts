import { expect, test } from "vitest"
import { findSettings } from "../../shared/settings-catalog"
import { settingsSource } from "./settings-catalog"

const v0 = {
  version: "19.6.0",
  sha256: "691bdc9e554988fdaa74b6337c2f3d7873742452505c7c18a799e71667b3f4a3",
}
const v1 = {
  version: "19.6.1",
  sha256: "1404178962e67a778da5cbb4d83a4cae92e1e5cd56214caac8cd853fc1435107",
}

test("R11-AC6 설치본 지문 불일치, 파일 전용 설정과 해당 버전의 빈 검색을 구분한다", () => {
  expect(findSettings("19.7.0", "")).toBeUndefined()
  expect(settingsSource({ ...v1, version: "19.7.0" })).toBeUndefined()
  expect(settingsSource({ ...v0, sha256: v1.sha256 })).toBeUndefined()
  expect(settingsSource({ ...v1, sha256: v0.sha256 })).toBeUndefined()
  expect(findSettings(v0.version, "out.enabled")?.map((row) => row.id)).toContain("out.enabled")
  expect(findSettings(v1.version, "out.enabled")?.some((row) => row.id === "out.enabled")).toBe(
    false,
  )
  expect(findSettings(v1.version, "modelPreset")?.some((row) => row.id === "modelPreset")).toBe(
    false,
  )
  expect(findSettings(v0.version, "no such desktop setting")).toEqual([])
})

test.each([v0, v1])(
  "R11-AC6 $version · 한영 이름, 원래 키와 설명을 대소문자나 바깥 공백 없이 찾는다",
  (build) => {
    for (const query of [
      "  제공자별 동시 요청 한도  ",
      "MAX IN-FLIGHT REQUESTS",
      "providers.maxInFlightRequests",
      "maximum concurrent llm requests per provider",
    ]) {
      expect(findSettings(build.version, query)?.map((row) => row.id)).toEqual([
        "providers.maxInFlightRequests",
      ])
    }
    const rows = findSettings(build.version, "   ") ?? []
    expect([...new Set(rows.map((row) => row.tab))]).toEqual([
      "appearance",
      "model",
      "interaction",
      "context",
      "memory",
      "files",
      "shell",
      "tools",
      "tasks",
      "providers",
    ])
    expect(rows.map((row) => row.id)).toEqual([...new Set(rows.map((row) => row.id))])
    expect(rows.filter((row) => row.id.includes("Resets.autoRedeem")).map((row) => row.id)).toEqual(
      [
        "codexResets.autoRedeem5h",
        "codexResets.autoRedeemWeekly",
        "claudeResets.autoRedeem5h",
        "claudeResets.autoRedeemWeekly",
        "claudeResets.autoRedeemFable",
      ],
    )
  },
)

test("R11-AC6 편집 분류가 실제 CLI 메뉴의 숨김, 순서 및 적용 조건을 보존한다", () => {
  const rows = new Map(findSettings(v1.version, "")?.map((row) => [row.id, row]))
  for (const key of [
    "tui.wheelLines",
    "workspace.additionalDirectories",
    "model.toolCallLoopGuard.exemptTools",
  ]) {
    expect(rows.has(key)).toBe(false)
  }
  expect(rows.get("contextFiles.extra")).toMatchObject({
    editor: "text",
    type: "array",
    evidence: "condition",
    condition: "contextFilesExtraNotProject",
  })
  expect(rows.get("providers.maxInFlightRequests")).toMatchObject({ editor: "providerLimits" })
  expect(rows.get("compaction.methodOrder")).toMatchObject({
    editor: "multiselect",
    ordered: true,
    choices: [
      ["remote", "Server compaction"],
      ["snapcompact", "Snapcompact"],
      ["handoff", "Handoff"],
      ["spotlight", "Spotlight"],
      ["shake", "Shake"],
      ["smolscan", "Smolscan"],
      ["soft", "Soft compaction"],
    ],
  })
  expect(rows.get("compaction.thresholdTokens")?.choices?.[0]).toEqual(["default", "Default"])
  expect(rows.get("spelling.autocomplete")?.choices?.map(([value]) => value)).not.toContain("apple")
  expect(rows.get("tier.openai")?.choices).toContainEqual(["ultrafast", "Ultrafast"])
  expect(rows.get("externalThinking")?.warning).toContain("account-level enforcement")
  for (const id of [
    "theme.dark",
    "theme.light",
    "composer.shape",
    "todo.backend",
    "defaultThinkingLevel",
    "auth.unpausedProviders",
  ]) {
    expect(rows.get(id)?.evidence).toBe("runtime")
    expect(rows.get(id)?.choices).toBeUndefined()
  }
  expect(rows.get("auth.unpausedProviders")?.condition).toBe("unpausedProvidersNotProject")
})

test.each([v0, v1])(
  "R11-AC6 $version · 두 조건부 수치 설정과 네 주소의 출처와 편집 방식을 구분한다",
  (build) => {
    const rows = new Map(findSettings(build.version, "")?.map((row) => [row.id, row]))
    for (const [id, condition] of [
      ["retry.usageReservePct", "usageAwareFallbackEnabled"],
      ["advisor.maxNotesPerUpdate", "advisorEnabled"],
    ] as const) {
      expect(rows.get(id)).toMatchObject({
        evidence: "condition",
        condition,
        editor: "submenu",
        type: "number",
      })
    }
    for (const key of [
      "collab.relayUrl",
      "share.serverUrl",
      "stream.serverUrl",
      "skills.registryUrl",
    ]) {
      expect(rows.get(key)).toMatchObject({ evidence: "static", type: "string", editor: "text" })
    }
  },
)

test.each([v0, v1])(
  "R11-AC6 $version · CLI에서 보이는 이름을 저장 키로 오인하지 않는다",
  (build) => {
    const list = new Map(findSettings(build.version, "")?.map((item) => [item.id, item]))
    expect(findSettings(build.version, "Long (1h+)")?.map((item) => item.id)).toContain(
      "providers.cacheRetention",
    )
    expect(list.get("providers.cacheRetention")?.choices).toEqual([
      ["auto", "Auto"],
      ["short", "Short (5m)"],
      ["long", "Long (1h+)"],
      ["none", "Off"],
    ])
    expect(list.get("advisor.continueSeverity")?.choices).toEqual([
      ["nit", "Nit"],
      ["concern", "Concern"],
      ["blocker", "Blocker"],
    ])
    const effort = list.get("task.maxEffort")?.choices
    expect(effort?.[0]).toEqual(["minimal", "min"])
    expect(effort?.map(([value]) => value)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ])
    expect(list.get("images.urls.backends")?.choices?.slice(0, 2)).toEqual([
      ["imgur", "Imgur"],
      ["imageshack", "ImageShack"],
    ])
    expect(list.get("spelling.autocomplete")?.unlistedValues).toContain("apple")
    expect(list.get("composer.recallClearedDrafts")?.description).toBeUndefined()
  },
)
test("R11-AC7 비밀 항목은 이름으로만 찾고 파일 전용 인증 키는 노출하지 않는다", () => {
  const rows = findSettings(v0.version, "") ?? []
  expect(
    rows
      .filter((row) => row.secret)
      .map((row) => row.id)
      .sort(),
  ).toEqual(["hindsight.apiToken", "live.apiKey", "mnemopi.embeddingApiKey", "mnemopi.llmApiKey"])
  for (const id of [
    "auth.broker.token",
    "dev.autoqaPush.token",
    "searxng.token",
    "searxng.basicPassword",
    "images.urls.credentials",
  ]) {
    expect(rows.some((row) => row.id === id)).toBe(false)
  }
  for (const row of rows) {
    expect(row).not.toHaveProperty("value")
    expect(row).not.toHaveProperty("defaultValue")
  }
})
