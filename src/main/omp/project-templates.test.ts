import { hash } from "node:crypto"
import { expect, test } from "vitest"
import {
  previewProjectTemplates,
  type TemplateKey,
  type TemplatePath,
  type TemplateTargets,
} from "./project-templates"

const all = ["tdd", "sdd", "log", "docs", "handoff"] as const

function created(path: TemplatePath, selected: readonly TemplateKey[], targets?: TemplateTargets) {
  const result = previewProjectTemplates("ko", path, null, selected, targets)
  if (result.kind !== "create") throw new Error(result.kind)
  return result.bytes
}

function reviewed(name: TemplatePath, status: "applied" | "unchanged") {
  const bytes = created(name, all)
  return { status, reviewed: bytes, current: { name, bytes: Buffer.from(bytes) } }
}

const targets = {
  "WORKLOG.md": reviewed("WORKLOG.md", "applied"),
  "DOCUMENTATION.md": reviewed("DOCUMENTATION.md", "unchanged"),
  "HANDOFF.md": reviewed("HANDOFF.md", "applied"),
}

test("R12-AC9 새 AGENTS.md에는 선택한 TDD 원문을 한 번만 제안한다", () => {
  expect(hash("sha256", created("AGENTS.md", ["tdd", "tdd"]))).toBe(
    "c3495dae60e05d4cddc5ce28d7e12c553fbb7aca9f8c17a6bb84e989feac2114",
  )
  expect(previewProjectTemplates("ko", "AGENTS.md", null, [])).toEqual({ kind: "unchanged" })
})

test("R12-AC9 검토한 v1 구역과 전체 결과의 바이트는 선택 순서와 무관하다", () => {
  for (const [path, key, digest] of [
    ["AGENTS.md", "sdd", "c8f81e7d35db1f95e256efb99d353eac351ab781336f3826ca42df947fc07a9a"],
    ["AGENTS.md", "log", "0f1162f782aec698c068674e2de06ebf4b2626a0fbb10bf9042f4272b9740928"],
    ["WORKLOG.md", "log", "86313a0f24a36e045c3829fa530ba3d6379dcb2776f13c432edc45555fc76823"],
    ["AGENTS.md", "docs", "6ab207470ab85f3a2ff95a0baf49f5f1a1c7862e9407993d85486037baa3561c"],
    [
      "DOCUMENTATION.md",
      "docs",
      "aa3ebca2e4a5d6268e12268557029ad16e7a905a3f7d4c64fb44ba0b12c89091",
    ],
    ["AGENTS.md", "handoff", "f173066516359cd94d05d2d7e0e4cd778ad89bd66e300558ddceb2a9786838af"],
    ["HANDOFF.md", "handoff", "a3ab39eb65dd161603427e495ae0f84e6a6cce7b52b162c88a4c3bb1ccd514a4"],
  ] as const) {
    expect(hash("sha256", created(path, [key], targets))).toBe(digest)
  }
  const combined = created("AGENTS.md", all, targets)
  expect(hash("sha256", combined)).toBe(
    "3abd700195495f8275f9f9504e1f55b0c775feb19752b48e83822f87e64c8fd4",
  )
  expect(created("AGENTS.md", [...all].reverse(), targets)).toEqual(combined)
  expect(created("AGENTS.md", all, targets)).toEqual(combined)
})

test("R12-AC10 대상 문서가 빠지거나 쓰기에 실패하면 남은 제안도 재검토한다", () => {
  expect(previewProjectTemplates("ko", "AGENTS.md", null, ["log", "docs", "handoff"])).toEqual({
    kind: "review",
    blocked: ["WORKLOG.md", "DOCUMENTATION.md", "HANDOFF.md"],
    suggestion: "",
  })
  const worklog = targets["WORKLOG.md"]
  for (const rejected of [
    "excluded",
    "failed",
    "conflict",
    { ...worklog, current: null },
    { ...worklog, current: { ...worklog.current, name: "worklog.md" } },
    { ...worklog, current: { ...worklog.current, bytes: Buffer.from("외부 수정") } },
  ] as const) {
    const result = previewProjectTemplates("ko", "AGENTS.md", null, all, {
      ...targets,
      "WORKLOG.md": rejected,
      "HANDOFF.md": "created-externally",
    })
    expect(result).toEqual({
      kind: "review",
      blocked: ["WORKLOG.md", "HANDOFF.md"],
      suggestion: created("AGENTS.md", ["tdd", "sdd", "docs"], targets).toString(),
    })
  }
  expect(created("HANDOFF.md", ["handoff"])).toEqual(targets["HANDOFF.md"].reviewed)
})

function agents(text: string) {
  return previewProjectTemplates(
    "ko",
    "AGENTS.md",
    { name: "AGENTS.md", bytes: Buffer.from(text) },
    ["tdd"],
  )
}

const tdd = created("AGENTS.md", ["tdd"]).toString()
const unmarked = tdd.split("\n").slice(1, 4).join("\n")

test("R12-AC9 이미 있는 구역과 링크는 다시 제안하지 않고 없는 구역만 추가한다", () => {
  const full = created("AGENTS.md", all, targets).toString()
  for (const text of [full, full.trimEnd()]) {
    const current = { name: "AGENTS.md", bytes: Buffer.from(text) }
    expect(previewProjectTemplates("ko", "AGENTS.md", current, all, targets).kind).toBe("unchanged")
  }
  const existing = created("AGENTS.md", ["log"], targets).toString()
  const current = { name: "AGENTS.md", bytes: Buffer.from(existing) }
  expect(previewProjectTemplates("ko", "AGENTS.md", current, ["log", "tdd"], targets)).toEqual({
    kind: "append",
    bytes: Buffer.from(`${existing}\n${tdd}`),
    suggestion: tdd,
  })
  for (const { current } of Object.values(targets)) {
    expect(previewProjectTemplates("ko", current.name, current, all).kind).toBe("unchanged")
  }
})

test("R12-AC9 기존 링크도 대상 확인 전에는 검토로 남기며 링크 원문을 다시 제안하지 않는다", () => {
  const bytes = created("AGENTS.md", ["log"], targets)
  const current = { name: "AGENTS.md", bytes: Buffer.from(bytes) }
  const changed = { ...targets["WORKLOG.md"].current, bytes: Buffer.from("대상 수정") }
  for (const unverified of [
    {},
    { "WORKLOG.md": "excluded" },
    { "WORKLOG.md": { ...targets["WORKLOG.md"], current: changed } },
  ] as const) {
    for (const [keys, suggestion] of [
      [["log"], ""],
      [["log", "tdd"], tdd],
    ] as const) {
      expect(previewProjectTemplates("ko", "AGENTS.md", current, keys, unverified)).toEqual({
        kind: "review",
        blocked: ["WORKLOG.md"],
        suggestion,
      })
    }
  }
  expect(previewProjectTemplates("ko", "AGENTS.md", current, ["log"], targets)).toEqual({
    kind: "unchanged",
  })
  expect(current.bytes).toEqual(bytes)
})

test("R12-AC9 표식 없이 같은 제목·본문이 있어도 중복하지 않고 코드 예시는 구별한다", () => {
  const text = `\uFEFF기존 문서\n\n${unmarked}`.replaceAll("\n", "\r\n")
  expect(agents(text).kind).toBe("unchanged")
  expect(agents(`${text}\r\n다음 줄`).kind).toBe("unchanged")
  expect(agents(`${text} 다른 내용`).kind).toBe("append")
  expect(agents(`### ${unmarked}`).kind).toBe("append")
  const example = `   ~~~~md\n${unmarked}\n~~~\n~~~~~\n`
  expect(agents(example)).toEqual({
    kind: "append",
    bytes: Buffer.from(`${example}\n${tdd}`),
    suggestion: tdd,
  })
})

test("R12-AC10 변형·반복·중첩·고립·구버전·코드 안 표식은 파일 전체를 비교용으로 남긴다", () => {
  const sdd = created("AGENTS.md", ["sdd"]).toString()
  for (const text of [
    tdd.replace("먼저", "나중에"),
    tdd + tdd,
    tdd.replace(unmarked, sdd),
    tdd.split("\n")[0] ?? "",
    "<!-- /omp-desktop:tdd:v1 -->",
    tdd.replaceAll(":v1", ":v0"),
    tdd.replaceAll("tdd", "unknown"),
    tdd.replaceAll("omp-desktop:", "OMP-Desktop:"),
    tdd.replaceAll("<!-- ", "<!--"),
    `본문 ${tdd}`,
    `\`\`\`markdown\n${tdd}\`\`\``,
    created("WORKLOG.md", ["log"]).toString(),
  ]) {
    const current = { name: "AGENTS.md", bytes: Buffer.from(text) }
    const result = previewProjectTemplates("ko", "AGENTS.md", current, ["sdd", "tdd"])
    expect(result.kind).toBe("conflict")
    expect(result).toEqual({ kind: "conflict", reason: "marker", suggestion: `${tdd}\n${sdd}` })
    expect(current.bytes.toString()).toBe(text)
  }
})

test("R12-AC10 코드 블록은 같은 종류의 충분히 긴 닫는 줄이 필요하다", () => {
  for (const text of ["```ts\n코드", "~~~\n```", "````\n```", "~~~\n~~~미완성"]) {
    const result = agents(text)
    expect(result.kind).toBe("conflict")
    expect(result).toEqual({ kind: "conflict", reason: "fence", suggestion: tdd })
  }
  expect(agents("```md\n~~~\n````  ").kind).toBe("append")
})

test("R12-AC9 기존 BOM·혼합 줄 끝·마지막 글자를 보존하고 한 줄 띄운다", () => {
  for (const [original, gap, eol] of [
    ["", "", "\n"],
    ["\uFEFF", "", "\n"],
    ["기존 본문", "\n\n", "\n"],
    ["기존 본문\n", "\n", "\n"],
    ["한글\r\n마지막", "\r\n\r\n", "\r\n"],
    ["\uFEFF앞\r\n중간\r뒤\n끝", "\r\n\r\n", "\r\n"],
    ["앞\r뒤\r", "\r", "\r"],
  ] as const) {
    const result = agents(original)
    if (result.kind !== "append") throw new Error(result.kind)
    expect(result.bytes).toEqual(Buffer.from(original + gap + tdd.replaceAll("\n", eol)))
    expect(result.suggestion).toBe(tdd)
    expect(agents(result.bytes.toString()).kind).toBe("unchanged")
  }
})

test("R12-AC10 잘못된 파일명과 지원하지 않는 인코딩은 덮지 않는다", () => {
  for (const [name, bytes, reason] of [
    ["agents.md", Buffer.from("원문"), "name"],
    ["AGENTS.md", Buffer.from([0xff, 0xfe]), "encoding"],
    ["AGENTS.md", Buffer.from("본문\0"), "encoding"],
  ] as const) {
    const result = previewProjectTemplates("ko", "AGENTS.md", { name, bytes }, ["tdd"])
    expect(result.kind).toBe("conflict")
    expect(result).toEqual({ kind: "conflict", reason, suggestion: tdd })
  }
  const sibling = { name: "worklog.md", bytes: Buffer.from("작업") }
  expect(previewProjectTemplates("ko", "WORKLOG.md", sibling, ["log"])).toMatchObject({
    kind: "conflict",
    reason: "name",
  })
})

test("R12-AC10 원본과 BOM·줄 끝을 복원한 제안이 각각 1 MiB 이하여야 한다", () => {
  const limit = 1024 * 1024
  const head = "\uFEFF첫 줄\r\n"
  const added = `\r\n\r\n${tdd.replaceAll("\n", "\r\n")}`
  const original = head + "x".repeat(limit - Buffer.byteLength(head + added))
  const fits = agents(original)
  if (fits.kind !== "append") throw new Error(fits.kind)
  expect(fits.bytes.length).toBe(limit)
  expect(agents(fits.bytes.toString()).kind).toBe("unchanged")
  for (const text of [`${original}x`, `${original}${added}x`]) {
    const result = agents(text)
    expect(result.kind).toBe("conflict")
    expect(result).toEqual({ kind: "conflict", reason: "size", suggestion: tdd })
  }
})

test("R12-AC10 대상 문서 자체가 충돌 상태라면 새 링크도 보류한다", () => {
  for (const bytes of [Buffer.from("~~~"), Buffer.from("잘못된\0내용"), Buffer.from(tdd)]) {
    const current = { name: "WORKLOG.md", bytes }
    const result = previewProjectTemplates("ko", "AGENTS.md", null, ["log"], {
      "WORKLOG.md": { status: "unchanged", reviewed: bytes, current },
    })
    expect(result.kind).toBe("review")
    expect(result).toEqual({ kind: "review", blocked: ["WORKLOG.md"], suggestion: "" })
  }
})

test("R12-AC9 영문 규칙과 연결 문서가 같은 뜻과 대상 경로를 유지한다", () => {
  const en = previewProjectTemplates("en", "AGENTS.md", null, all, targets)
  if (en.kind !== "create") throw new Error(en.kind)
  expect(en.bytes.toString()).toBe(en.suggestion)
  expect(en.suggestion).not.toMatch(/[가-힣]|\r|\uFEFF/u)
  expect(en.suggestion).toMatch(/## Test-driven development[\s\S]*## Spec-driven development/)
  for (const [path, heading] of [
    ["WORKLOG.md", "Work log"],
    ["DOCUMENTATION.md", "Documentation guide"],
    ["HANDOFF.md", "Handoff"],
  ] as const) {
    expect(en.suggestion).toContain(`](${path})`)
    const sibling = previewProjectTemplates("en", path, null, all)
    if (sibling.kind !== "create") throw new Error(sibling.kind)
    expect(sibling.suggestion).toContain(`## ${heading}`)
    expect(sibling.suggestion).not.toMatch(/[가-힣]/u)
    const current = { name: path, bytes: sibling.bytes }
    expect(previewProjectTemplates("ko", path, current, all).kind).toBe("unchanged")
  }
  expect(
    previewProjectTemplates("ko", "AGENTS.md", { name: "AGENTS.md", bytes: en.bytes }, all, targets)
      .kind,
  ).toBe("unchanged")
})

test.each(["ko", "en"] as const)(
  "R12-AC9·10 %s 구역을 다른 언어로 중복 추가하거나 바꿔 쓰지 않는다",
  (language) => {
    const other = language === "en" ? "ko" : "en"
    const name = "AGENTS.md"
    const original = previewProjectTemplates(language, name, null, ["tdd"])
    const sdd = previewProjectTemplates(other, name, null, ["sdd"])
    if (original.kind !== "create" || sdd.kind !== "create") throw new Error("템플릿 누락")
    const marked = original.suggestion
    const plain = marked.split("\n").slice(1, 4).join("\n")
    for (const section of [marked, plain]) {
      const bytes = Buffer.from(`\uFEFF본문\n\n${section}`.replaceAll("\n", "\r\n"))
      const current = { name, bytes }
      expect(previewProjectTemplates(other, name, current, ["tdd"]).kind).toBe("unchanged")
      const result = previewProjectTemplates(other, name, current, ["tdd", "sdd"])
      if (result.kind !== "append") throw new Error(result.kind)
      expect(result.suggestion).toBe(sdd.suggestion)
      expect(result.bytes.subarray(0, bytes.length)).toEqual(bytes)
      expect(
        previewProjectTemplates(language, name, { name, bytes: result.bytes }, ["tdd", "sdd"]).kind,
      ).toBe("unchanged")
    }
    const altered = { name, bytes: Buffer.from(marked.replace("## ", "## Edited ")) }
    expect(previewProjectTemplates(other, name, altered, ["tdd"])).toMatchObject({
      kind: "conflict",
      reason: "marker",
    })
  },
)
