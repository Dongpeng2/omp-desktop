import { decodeFile, encodeFile } from "../files/codec"
import { DesktopError } from "../ipc"

const limit = 1024 * 1024

export const siblings = {
  log: "WORKLOG.md",
  docs: "DOCUMENTATION.md",
  handoff: "HANDOFF.md",
} as const
export type TemplateKey = "tdd" | "sdd" | keyof typeof siblings
type Sibling = (typeof siblings)[keyof typeof siblings]
export type TemplatePath = "AGENTS.md" | Sibling
type Document = { name: string; bytes: Buffer }

// 성공 상태는 이번에 선택·검토한 대상의 승인본과 반영 후 다시 확인한 원문이다.
type Target =
  | "excluded"
  | "failed"
  | "conflict"
  | "created-externally"
  | { status: "applied" | "unchanged"; reviewed: Buffer; current: Document | null }
export type TemplateTargets = Partial<Record<Sibling, Target>>

function confirmed(path: Sibling, target: Target | undefined) {
  return (
    target !== undefined &&
    typeof target !== "string" &&
    (target.status === "applied" || target.status === "unchanged") &&
    target.current !== null &&
    target.reviewed.length <= limit &&
    target.current.bytes.equals(target.reviewed) &&
    typeof inspectDocument(path, target.current) !== "string"
  )
}

export type TemplateLanguage = "ko" | "en"

function block(key: TemplateKey, path: TemplatePath, ko: [string, string], en: [string, string]) {
  const marker = `omp-desktop:${key}:v1`
  function section(language: TemplateLanguage, [title, paragraph]: [string, string]) {
    const body = `## ${title}\n\n${paragraph}\n`
    return { key, path, language, body, text: `<!-- ${marker} -->\n${body}<!-- /${marker} -->\n` }
  }
  return [section("ko", ko), section("en", en)]
}

// 같은 구역으로 중복을 검사하되, 새 문구만 검토한 언어로 고른다.
const templates = [
  block(
    "tdd",
    "AGENTS.md",
    [
      "테스트 우선 개발",
      "동작을 변경할 때 바뀔 동작을 외부에서 확인하는 시험을 먼저 작성한다. 시험이 의도한 이유로 실패하는지 확인한 뒤 필요한 부분만 구현하고 같은 시험을 다시 실행한다. 사용자 요청이나 기존 규칙이 다르면 그 지시를 따른다.",
    ],
    [
      "Test-driven development",
      "Before changing behavior, write a test that checks the new behavior from the outside. Check that it fails for the expected reason. Implement only what is needed, then run the same test again. If the user’s request or existing project rules say otherwise, follow those instructions.",
    ],
  ),
  block(
    "sdd",
    "AGENTS.md",
    [
      "명세 우선 개발",
      "사용자가 관찰할 결과와 확인 방법을 구현 전에 정한다. 기존 명세가 있으면 그 내용과 변경 요청을 대조한다. 사용자 요청이나 기존 규칙이 다르면 그 지시를 따른다.",
    ],
    [
      "Spec-driven development",
      "Before implementing a change, describe the result the user should see and how to verify it. If a specification already exists, compare it with the request. If the user’s request or existing project rules say otherwise, follow those instructions.",
    ],
  ),
  block(
    "log",
    "AGENTS.md",
    [
      "작업 기록",
      "작업 기록을 작성할 때 [작업 기록](WORKLOG.md)에 결과와 확인 근거를 남긴다. 비밀값과 개인 경로는 기록하지 않는다.",
    ],
    [
      "Work log",
      "When recording work, put the outcome and verification results in the [work log](WORKLOG.md). Leave out secrets and personal paths.",
    ],
  ),
  block(
    "log",
    siblings.log,
    [
      "작업 기록",
      "날짜, 목적, 변경 결과, 확인한 내용과 남은 문제를 구분한다. 비밀값과 개인 경로는 기록하지 않는다.",
    ],
    [
      "Work log",
      "Record the date, purpose, changes, verification results and remaining issues separately. Leave out secrets and personal paths.",
    ],
  ),
  block(
    "docs",
    "AGENTS.md",
    [
      "문서 분류",
      "문서를 추가할 때 [문서 안내](DOCUMENTATION.md)에서 용도에 맞는 분류를 확인한다.",
    ],
    [
      "Documentation",
      "Before adding a document, check the [documentation guide](DOCUMENTATION.md) for the right category.",
    ],
  ),
  block(
    "docs",
    siblings.docs,
    [
      "문서 안내",
      "요구사항, 선택한 이유, 반복할 수 있는 절차를 구분해 저장소에 이미 있는 해당 문서 위치에 둔다. 알맞은 위치가 없으면 새 위치를 만들기 전에 사용자에게 확인한다. 같은 내용을 복사하지 말고 원문을 연결한다.",
    ],
    [
      "Documentation guide",
      "Keep requirements, the reasons behind decisions and repeatable procedures separate. Use the existing locations in this repository. If none fits, ask the user before creating a new location. Link to the original instead of duplicating it.",
    ],
  ),
  block(
    "handoff",
    "AGENTS.md",
    [
      "인수인계",
      "작업을 넘길 때는 [인수인계](HANDOFF.md)에 완료한 범위와 다음 행동을 구분한다. 비밀값과 개인 경로는 기록하지 않는다.",
    ],
    [
      "Handoff",
      "When handing off work, distinguish completed work from next steps in the [handoff](HANDOFF.md). Leave out secrets and personal paths.",
    ],
  ),
  block(
    "handoff",
    siblings.handoff,
    [
      "인수인계",
      "목표, 완료한 범위, 확인한 결과, 미확인 항목과 다음 행동을 남긴다. 비밀값과 개인 경로는 기록하지 않는다.",
    ],
    [
      "Handoff",
      "Record the goal, completed work, verification results, outstanding checks and next steps. Leave out secrets and personal paths.",
    ],
  ),
].flat()

function existingBlocks(path: TemplatePath, source: string) {
  const present = new Set<TemplateKey>()
  const text = source.endsWith("\n") ? source : `${source}\n`
  let fence = ""
  for (let start = 0; start < text.length; ) {
    const end = text.indexOf("\n", start)
    const line = text.slice(start, end)
    // 표식은 한 쌍을 본문까지 통째로 확인한다. 일부만 일치하면 덧붙이지 않는다.
    if (/omp-desktop\s*:|<!--\s*(?:\/\s*)?omp-desktop\b/i.test(line)) {
      const item = templates.find((b) => b.path === path && text.startsWith(b.text, start))
      if (fence || !item || present.has(item.key)) return "marker"
      present.add(item.key)
      start += item.text.length
      continue
    }
    const boundary = /^ {0,3}(`{3,}|~{3,})(.*)$/s.exec(line)
    if (boundary) {
      const [, run = "", rest = ""] = boundary
      if (fence) {
        if (run.startsWith(fence) && /^[ \t]*$/.test(rest)) fence = ""
      } else if (run.startsWith("~") || !rest.includes("`")) {
        fence = run
      }
    } else if (!fence && line.startsWith("## ")) {
      const item = templates.find((b) => b.path === path && text.startsWith(b.body, start))
      if (item) present.add(item.key)
    }
    start = end + 1
  }
  return fence ? "fence" : present
}

function inspectDocument(path: TemplatePath, current: Document | null) {
  if (current && current.name !== path) return "name"
  if (current && current.bytes.length > limit) return "size"
  try {
    const original = current ? decodeFile(current.bytes) : { text: "", bom: false }
    const text = original.text.replace(/\r\n?/g, "\n")
    const existing = existingBlocks(path, text)
    return typeof existing === "string" ? existing : { original, text, existing }
  } catch (error) {
    if (error instanceof DesktopError && error.code === "unsupported") return "encoding"
    throw error
  }
}

export function previewProjectTemplates(
  language: TemplateLanguage,
  path: TemplatePath,
  current: Document | null,
  selected: readonly TemplateKey[],
  targets: TemplateTargets = {},
) {
  const chosen = templates.filter(
    (item) => item.language === language && item.path === path && selected.includes(item.key),
  )
  if (!chosen.length) return { kind: "unchanged" } as const
  const document = inspectDocument(path, current)
  const blocked: Sibling[] = []
  const additions: string[] = []
  for (const item of chosen) {
    const { key } = item
    if (path === "AGENTS.md" && key !== "tdd" && key !== "sdd") {
      const sibling = siblings[key]
      if (!confirmed(sibling, targets[sibling])) {
        blocked.push(sibling)
        continue
      }
    }
    if (typeof document !== "string" && document.existing.has(key)) continue
    additions.push(item.text)
  }
  const suggestion = additions.join("\n")
  if (typeof document === "string") {
    return { kind: "conflict", reason: document, suggestion } as const
  }
  if (blocked.length) return { kind: "review", blocked, suggestion } as const
  if (!suggestion) return { kind: "unchanged" } as const

  const { original, text } = document
  const gap = !text ? "" : text.endsWith("\n") ? "\n" : "\n\n"
  const bytes = encodeFile(original, text + gap + suggestion)
  if (bytes.length > limit) return { kind: "conflict", reason: "size", suggestion } as const
  if (current && !bytes.subarray(0, current.bytes.length).equals(current.bytes)) {
    return { kind: "conflict", reason: "encoding", suggestion } as const
  }
  return { kind: current ? "append" : "create", bytes, suggestion } as const
}
