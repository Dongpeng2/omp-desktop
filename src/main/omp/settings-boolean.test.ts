import { expect, test } from "vitest"
import { globalSettingCandidate } from "./settings-boolean"

const scrollbar = "tui.scrollbar"
const prose = "model.loopGuard.checkAssistantContent"

test("R11-AC7 기호 프리셋 후보는 인용 형태·이웃·개행을 보존하고 모호한 값을 거절한다", () => {
  const prefix = "\uFEFF# 합성 𐐀\r\nother: 2\r\nsymbolPreset: "
  const suffix = "  # 유지\r\n"
  for (const quote of ["", "'", '"']) {
    const original = Buffer.from(`${prefix}${quote}nerd${quote}${suffix}`)
    const input = Buffer.from(original)
    expect(globalSettingCandidate(input, "symbolPreset", "ascii")).toEqual(
      Buffer.from(`${prefix}${quote}ascii${quote}${suffix}`),
    )
    expect(globalSettingCandidate(input, "symbolPreset", "nerd")).toBe(input)
    expect(() => globalSettingCandidate(input, "symbolPreset", undefined)).toThrow("unsupported")
    expect(input).toEqual(original)
  }
  const absent = Buffer.from("other: 42\n")
  const added = globalSettingCandidate(absent, "symbolPreset", "unicode")
  expect(added.toString()).toBe("other: 42\nsymbolPreset: unicode\n")
  expect(globalSettingCandidate(added, "symbolPreset", undefined)).toEqual(absent)
  for (const value of ["custom", "ASCII", "true", "'nerd '", '"a\\x73cii"']) {
    const bytes = Buffer.from(`${prefix}${value}${suffix}`)
    expect(() => globalSettingCandidate(bytes, "symbolPreset", "ascii")).toThrow("unsupported")
  }
  expect(() => globalSettingCandidate(absent, "symbolPreset", true)).toThrow("unsupported")
  expect(() => globalSettingCandidate(absent, "colorBlindMode", "nerd")).toThrow("unsupported")
})

test("R11-AC7 전역 한 항목의 토큰만 교체하고 BOM·주석·비밀 이웃과 순서를 보존한다", () => {
  const prefix = "\uFEFF# 앞 𐐀\r\nlive:\r\n  apiKey: 'synthetic-neighbor'\r\ntui:\r\n  scrollbar:  "
  const suffix = "  # 유지\r\n  unknown: [1, 'false']\r\nother: false\r\n"
  const bytes = Buffer.from(`${prefix}true${suffix}`)
  const next = globalSettingCandidate(bytes, scrollbar, false)
  expect(next.equals(Buffer.from(`${prefix}false${suffix}`))).toBe(true)
  expect(bytes.equals(Buffer.from(`${prefix}true${suffix}`))).toBe(true)
})

test("R11-AC7 두 단계 아래의 항목만 바꾸고 같은 값·없는 항목 해제는 원문을 유지한다", () => {
  const prefix = "model:\n  loopGuard:\n    enabled: true\n    checkAssistantContent: "
  const suffix = "\ncheckAssistantContent: false\n"
  const bytes = Buffer.from(`${prefix}false${suffix}`)
  const next = globalSettingCandidate(bytes, prose, true)
  expect(next.equals(Buffer.from(`${prefix}true${suffix}`))).toBe(true)
  expect(globalSettingCandidate(next, prose, true).equals(next)).toBe(true)
  expect(globalSettingCandidate(bytes, "colorBlindMode", undefined).equals(bytes)).toBe(true)
  expect(globalSettingCandidate(bytes, scrollbar, undefined).equals(bytes)).toBe(true)
})

test("R11-AC7 해제는 같은 부모의 형제와 앞뒤 주석을 두고 지정한 한 줄만 지운다", () => {
  const prefix = "\uFEFFtui:\r\n    # 표시\r\n"
  const suffix = "    # 나머지\r\n    future: 2\r\nother: true\r\n"
  const bytes = Buffer.from(`${prefix}    scrollbar: false  \r\n${suffix}`)
  const next = globalSettingCandidate(bytes, scrollbar, undefined)
  expect(next.equals(Buffer.from(prefix + suffix))).toBe(true)
  const root = Buffer.from("\uFEFFcolorBlindMode: true\n# 유지\nother: true\n")
  const cleared = globalSettingCandidate(root, "colorBlindMode", undefined)
  expect(cleared.equals(Buffer.from("\uFEFF# 유지\nother: true\n"))).toBe(true)
})

test("R11-AC7 기존 블록 부모에 형제 들여쓰기와 줄 끝을 따라 한 줄만 추가한다", () => {
  const prefix = "\uFEFFmodel:\r\n  loopGuard:\r\n      future:\r\n        level: 2 # 단계\r\n"
  const suffix = "  # 다음 항목\r\n  other: false\r\nend: 3\r\n"
  const bytes = Buffer.from(prefix + suffix)
  const next = globalSettingCandidate(bytes, prose, false)
  const expected = Buffer.from(`${prefix}      checkAssistantContent: false\r\n${suffix}`)
  expect(next.equals(expected)).toBe(true)
  const root = globalSettingCandidate(Buffer.from("other: 3 # 값\n"), "colorBlindMode", true)
  expect(root.equals(Buffer.from("other: 3 # 값\ncolorBlindMode: true\n"))).toBe(true)
})

test.each<[string, string, boolean | undefined]>([
  ["", scrollbar, true],
  ["# 비어 있음\n", "colorBlindMode", false],
  ["other: true\n", scrollbar, true],
  ["model:\n  other: true\n", prose, false],
  ["tui: false\n", scrollbar, true],
  ["tui: null\n", scrollbar, undefined],
  ["tui:\n  - entry\n", scrollbar, true],
  ["tui: {scrollbar: true}\n", scrollbar, false],
  ["{colorBlindMode: false}\n", "colorBlindMode", true],
  ["model: {loopGuard: {checkAssistantContent: true}}\n", prose, false],
  ["tui:\n  scrollbar: True\n", scrollbar, true],
  ["tui:\n  scrollbar: FALSE\n", scrollbar, true],
  ["tui:\n  scrollbar: yes\n", scrollbar, true],
  ["tui:\n  scrollbar: ~\n", scrollbar, undefined],
  ["tui:\n  scrollbar: 'true'\n", scrollbar, false],
  ['tui:\n  scrollbar: "false"\n', scrollbar, undefined],
  ["tui:\n  scrollbar: 1\n", scrollbar, true],
  ["tui:\n  scrollbar: []\n", scrollbar, true],
  ["tui:\n  scrollbar: \n", scrollbar, true],
  ["tui:\n  scrollbar: true", scrollbar, false],
  ["tui:\r\n  scrollbar: true\n", scrollbar, false],
  ["tui:\n  scrollbar: true\r\n", scrollbar, true],
  ["tui:\n  scrollbar: true\n# bare\rcarriage\n", scrollbar, false],
  ["tui:\n  scrollbar: true\n", scrollbar, undefined],
  ["colorBlindMode: false\n", "colorBlindMode", undefined],
  ["tui:\n  other: 2\n  scrollbar: true # 유지\n", scrollbar, undefined],
  ["tui:\n  other: 2\n  scrollbar:\n    true\n", scrollbar, undefined],
  // 줄을 지우면 뒤의 빈 줄이 앞 블록 값에 흡수된다.
  ["other: |+\n  line\ncolorBlindMode: true\n\nend: 2\n", "colorBlindMode", undefined],
  ["tui:\n  scrollbar: true\n  scrollbar: false\n", scrollbar, true],
  ["tui:\n  scrollbar: &a true\nother: *a\n", scrollbar, false],
  ["tui:\n  scrollbar: !!bool true\n", scrollbar, true],
  ["tui:\n  <<: {scrollbar: true}\n", scrollbar, false],
  ["tui:\n  scrollbar: false\n---\nother: true\n", scrollbar, true],
  ["tui:\n  scrollbar: false\nother: [broken\n", scrollbar, true],
  ['tui:\n  scrollbar: true\n"tui.scrollbar": false\n', scrollbar, false],
  ["tui.scrollbar: true\n", scrollbar, undefined],
  ["model.loopGuard: false\nmodel:\n  loopGuard:\n    other: 1\n", prose, false],
  ["model:\n  loopGuard.checkAssistantContent: true\n  loopGuard:\n    other: 1\n", prose, true],
  ["model:\n  loopGuard:\n    checkAssistantContent.old: true\n", prose, false],
  ["secrets:\n  enabled: true\n", "secrets.enabled", false],
  ["todo:\n  reminders:\n    max: 1\n", "todo.reminders", true],
  ["collab:\n  relayUrl: 'https://example.invalid/'\n", "collab.relayUrl", false],
  ["share:\n  serverUrl: 'https://example.invalid/'\n", "share.serverUrl", false],
  ["stream:\n  serverUrl: 'https://example.invalid/'\n", "stream.serverUrl", false],
  ["skills:\n  registryUrl: 'https://example.invalid/'\n", "skills.registryUrl", false],
  ["dev:\n  autoqa: true\n", "dev.autoqa", false],
  ["task:\n  isolation:\n    enabled: true\n", "task.isolation.enabled", false],
  ["task:\n  completionProbe: false\n", "task.completionProbe", true],
  ["exa:\n  enabled: true\n", "exa.enabled", false],
  ["grep:\n  enabled: true\n", "grep.enabled", false],
  ["live:\n  apiKey: synthetic-neighbor\n", "live.apiKey", undefined],
  ["tui:\n  vimShowCommand: false\n", "tui.vimShowCommand", true],
  ["out:\n  enabled: false\n", "out.enabled", true],
  ["unknown: true\n", "unknown", false],
  ["tui:\n  scrollbar: true\n  apiKey: synthetic-neighbor\n", scrollbar, "false" as never],
])("R11-AC7 모호하거나 허용하지 않은 변경은 원문 노출 없이 차단한다 (%#)", (text, id, value) => {
  const bytes = Buffer.from(text)
  expect(() => globalSettingCandidate(bytes, id, value)).toThrow(/^unsupported$/)
  expect(bytes.equals(Buffer.from(text))).toBe(true)
})

test("R11-AC7 파일 부재·잘못된 UTF-8·원본이나 결과의 프로필 크기 초과를 거부한다", () => {
  // @ts-expect-error 파일이 없으면 새 파일이나 기본 설정을 만들지 않는다.
  expect(() => globalSettingCandidate(undefined, scrollbar, true)).toThrow(/^unsupported$/)
  const invalid = Buffer.concat([Buffer.from("colorBlindMode: true\n#"), Buffer.from([0xff, 10])])
  const full = Buffer.alloc(1024 * 1024, "x")
  full.write("colorBlindMode: true\n#")
  full[full.length - 1] = 10
  const over = Buffer.concat([full, Buffer.from("\n")])
  expect(() => globalSettingCandidate(invalid, "colorBlindMode", false)).toThrow(/^unsupported$/)
  expect(() => globalSettingCandidate(full, "colorBlindMode", false)).toThrow(/^unsupported$/)
  expect(() => globalSettingCandidate(over, "colorBlindMode", true)).toThrow(/^unsupported$/)
})
