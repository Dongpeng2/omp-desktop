import { hash } from "node:crypto"
import { type Document, isAlias, isMap, isNode, isScalar, isSeq, parseDocument } from "yaml"
import {
  type AgentDefinitionBody,
  type AgentDefinitionDiff,
  type AgentDefinitionProposal,
  validAgentText,
} from "../../shared/agent-definitions"

// main이 한 작업 위치와 사용자 범위에서 이미 열거한 모든 Markdown 원본. id는 원본별 불투명 키다.
type Target = { scope: "project" | "user"; id: string }
type File = Target & { bytes: Buffer }

const fields = ["name", "description", "tools", "model", "thinkingLevel", "mcp", "memory"]
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function decorated(node: unknown) {
  return isAlias(node) || (isNode(node) && (node.anchor || node.tag))
}

function parse(bytes: Buffer) {
  if (bytes.length > 1024 * 1024) return "unsupported"
  let text: string
  try {
    text = decoder.decode(bytes)
  } catch {
    return "malformed"
  }
  const start = /^\uFEFF?---(\r?\n)/.exec(text)
  if (!start || text.includes("\0")) return "malformed"
  const end = /^---(?:\r?\n|$)/gm
  end.lastIndex = start[0].length
  const close = end.exec(text)
  if (!close) return "malformed"
  const header = text.slice(start[0].length, close.index)
  if (/^%/m.test(header)) return "unsupported"

  let doc: Document
  try {
    doc = parseDocument(header, { logLevel: "error", prettyErrors: false, uniqueKeys: false })
  } catch {
    return "malformed"
  }
  if (doc.errors.length || !isMap(doc.contents)) return "malformed"
  if (doc.warnings.length || decorated(doc.contents)) return "unsupported"
  // 1단계 맵과 문자열 도구 목록만 읽는다. 별칭을 풀거나 임의의 값을 JS 객체로 변환하지 않는다.
  const seen = new Set<string>()
  for (const { key, value } of doc.contents.items) {
    if (!isScalar(key) || typeof key.value !== "string" || !fields.includes(key.value))
      return "unsupported"
    if (seen.has(key.value) || decorated(key) || decorated(value)) return "unsupported"
    seen.add(key.value)
  }
  const model = doc.get("model")
  if (model !== undefined && (typeof model !== "string" || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(model)))
    return "unsupported"
  if (
    (doc.has("thinkingLevel") && doc.get("thinkingLevel") !== "off") ||
    (doc.has("mcp") && doc.get("mcp") !== "none") ||
    (doc.has("memory") && doc.get("memory") !== false)
  )
    return "unsupported"

  const name = doc.get("name")
  const scalar = doc.get("description", true)
  if (!isScalar(scalar) || !scalar.range) return "malformed"
  const description = scalar.value
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9][\w-]*$/.test(name) ||
    /^(main|sub)$/i.test(name) ||
    typeof description !== "string" ||
    !description.trim()
  )
    return "malformed"
  if (!validAgentText(description, "description")) return "unsupported"
  const tools = doc.get("tools")
  if (
    tools != null &&
    (!isSeq(tools) ||
      tools.items.some(
        (item) =>
          !isScalar(item) ||
          decorated(item) ||
          typeof item.value !== "string" ||
          !item.value.trim(),
      ))
  )
    return "unsupported"
  return {
    summary: { name, description, declaresEmptyTools: isSeq(tools) && tools.items.length === 0 },
    text,
    bodyStart: end.lastIndex,
    eol: start[0].endsWith("\r\n") ? "\r\n" : "\n",
    descriptionStart: start[0].length + scalar.range[0],
    descriptionEnd: start[0].length + scalar.range[1],
  }
}

type Parsed = ReadonlyMap<File, ReturnType<typeof parse>>

function relation(files: readonly File[], file: File, name: string, known?: Parsed) {
  // listed는 두 범위에 한정한다. OMP의 대소문자 구분이나 최종 선택을 추정하지 않는다.
  const folded = name.toLowerCase()
  let overlap = 0
  let uncertain = false
  for (const other of files) {
    if (other === file) continue
    const parsed = known?.get(other) ?? parse(other.bytes)
    if (typeof parsed === "string") uncertain = true
    else if (parsed.summary.name === name) {
      if (other.scope === file.scope) return "duplicate"
      overlap++
    } else if (parsed.summary.name.toLowerCase() === folded) uncertain = true
  }
  if (uncertain || overlap > 1) return "uncertain"
  if (!overlap) return "listed"
  return file.scope === "project" ? "shadows" : "shadowed"
}

function select(files: readonly File[], target: Target) {
  let selected: File | undefined
  for (const file of files) {
    if (file.scope !== target.scope || file.id !== target.id) continue
    if (selected) return null
    selected = file
  }
  return selected
}

export function inspectAgentDefinition(files: readonly File[], target: Target) {
  const { scope } = target
  const file = select(files, target)
  if (file === null) return { scope, status: "uncertain" }
  if (!file) return { scope, status: "missing" }
  return summary(files, file)
}

function summary(files: readonly File[], file: File, known?: Parsed) {
  const { scope } = file
  const definition = known?.get(file) ?? parse(file.bytes)
  if (definition === "malformed")
    return { scope, status: definition, fallbackPossible: true } as const
  if (definition === "unsupported") return { scope, status: definition } as const
  return {
    scope,
    status: relation(files, file, definition.summary.name, known),
    ...definition.summary,
  } as const
}

export function summarizeAgentDefinitions(files: readonly File[]) {
  const known = new Map(files.map((file) => [file, parse(file.bytes)] as const))
  return files.map((file) => ({ id: file.id, ...summary(files, file, known) }))
}

function editableBody(body: string, eol: string) {
  if (eol === "\r\n") {
    if (/(?<!\r)\n/.test(body)) return false
    return validAgentText(body.replaceAll("\r\n", "\n"), "body")
  }
  return validAgentText(body, "body")
}

export function agentDefinitionBody(
  files: readonly File[],
  claim: Target & { sha256: string },
): AgentDefinitionBody | undefined {
  const file = select(files, claim)
  if (!file || hash("sha256", file.bytes) !== claim.sha256) return
  const definition = parse(file.bytes)
  if (typeof definition === "string") return
  const status = relation(files, file, definition.summary.name)
  if (status === "duplicate" || status === "uncertain") return
  const body = definition.text.slice(definition.bodyStart)
  return {
    body,
    editableBody: definition.summary.declaresEmptyTools && editableBody(body, definition.eol),
    editableDescription:
      definition.summary.declaresEmptyTools &&
      validAgentText(
        definition.text.slice(definition.descriptionStart, definition.descriptionEnd),
        "description",
      ),
  }
}

type Change = Target &
  (
    | { kind: "create"; sha256: null; bytes: Buffer }
    | ({ kind: "replace"; sha256: string } & AgentDefinitionProposal)
    | { kind: "delete"; sha256: string }
  )

function validatedChange(files: readonly File[], change: Change) {
  const selected = select(files, change)
  if (change.kind === "create" && (selected !== undefined || change.sha256 !== null)) return
  const file = change.kind === "create" ? change : selected
  if (!file) return
  const sha256 = hash("sha256", file.bytes)
  if (change.kind !== "create" && change.sha256 !== sha256) return
  const definition = parse(file.bytes)
  if (typeof definition === "string" || !definition.summary.declaresEmptyTools) return
  const status = relation(files, file, definition.summary.name)
  if (status === "duplicate" || status === "uncertain") return

  if (change.kind !== "replace") return { file, sha256, status, definition }

  // YAML을 다시 직렬화하지 않는다. 스칼라 위치가 밀리지 않도록 뒤쪽 본문부터 바꾼다.
  const { text, bodyStart, eol, descriptionStart, descriptionEnd, summary } = definition
  let candidate = text
  if (change.body !== undefined) {
    if (!validAgentText(change.body, "body") || !editableBody(text.slice(bodyStart), eol)) return
    let body = eol === "\n" ? change.body : change.body.replaceAll("\n", eol)
    if (body && text.endsWith("\n") && !body.endsWith("\n")) body += eol
    if (!text.endsWith("\n") && body.endsWith("\n")) body = body.slice(0, -eol.length)
    candidate = text.slice(0, bodyStart)
    if (body && !candidate.endsWith("\n")) candidate += eol
    candidate += body
  }
  if (change.description !== undefined && change.description !== summary.description) {
    if (
      !validAgentText(text.slice(descriptionStart, descriptionEnd), "description") ||
      !validAgentText(change.description, "description")
    )
      return
    candidate =
      candidate.slice(0, descriptionStart) +
      JSON.stringify(change.description) +
      candidate.slice(descriptionEnd)
  }
  if (candidate === text || candidate.endsWith("\n") !== text.endsWith("\n")) return
  const bytes = Buffer.from(candidate)
  const next = parse(bytes)
  if (
    typeof next === "string" ||
    !next.summary.declaresEmptyTools ||
    next.summary.name !== summary.name ||
    next.summary.description !== (change.description ?? summary.description)
  )
    return
  return { file, sha256, status, definition, bytes, next }
}

// status는 존재하는 쪽 문서의 두 범위 간 관계뿐이다. 저장이나 OMP의 선택을 뜻하지 않는다.
export function previewAgentDefinition(files: readonly File[], change: Change) {
  const result = validatedChange(files, change)
  if (!result) return
  const { scope, id } = change
  const { file, sha256, status, bytes } = result
  const snapshot = { bytes: Buffer.from(file.bytes), sha256 }
  if (change.kind === "create") return { scope, id, status, before: null, after: snapshot }
  if (!bytes) return { scope, id, status, before: snapshot, after: null }
  return { scope, id, status, before: snapshot, after: { bytes, sha256: hash("sha256", bytes) } }
}

export function compareAgentDefinition(
  files: readonly File[],
  proposal: Target & { sha256: string } & AgentDefinitionProposal,
): AgentDefinitionDiff | undefined {
  for (const key in proposal) {
    if (!["id", "scope", "sha256", "description", "body"].includes(key)) return
  }
  const result = validatedChange(files, { ...proposal, kind: "replace" })
  if (!result?.next) return
  const { definition, next } = result
  const { text, bodyStart, descriptionStart, descriptionEnd } = definition
  const diff: AgentDefinitionDiff = {}
  if (next.summary.description !== definition.summary.description) {
    diff.description = {
      removed: text.slice(descriptionStart, descriptionEnd),
      added: next.text.slice(next.descriptionStart, next.descriptionEnd),
    }
  }
  if (proposal.body !== undefined) {
    const before = text.slice(bodyStart)
    const after = next.text.slice(next.bodyStart)
    if (before !== after) {
      let startLine = text[bodyStart - 1] === "\n" ? 1 : 2
      for (let i = 0; i < bodyStart; i++) if (text[i] === "\n") startLine++
      diff.body = changedLines(before, after, startLine)
    }
  }
  return diff
}

function changedLines(before: string, after: string, startLine: number) {
  const limit = Math.min(before.length, after.length)
  let start = 0
  for (let i = 0; i < limit && before[i] === after[i]; i++) {
    if (before[i] === "\n") {
      start = i + 1
      startLine++
    }
  }
  // 앞에서 제외한 줄과 겹치지 않고 양쪽 모두 줄 경계인 뒷부분만 제외한다.
  let suffix = 0
  for (let i = 1; i <= limit - start && before.at(-i) === after.at(-i); i++) {
    if (
      (i === before.length || before.at(-i - 1) === "\n") &&
      (i === after.length || after.at(-i - 1) === "\n")
    )
      suffix = i
  }
  return {
    startLine,
    removed: before.slice(start, before.length - suffix),
    added: after.slice(start, after.length - suffix),
  }
}
