import { isDeepStrictEqual } from "node:util"
import { DesktopError } from "../ipc"

export type Started = { toolCallId: string; toolName: string; args: Record<string, unknown> }

// OMP 19.6.x는 JSON 이스케이프 후 남은 제어 문자를 지우고 여러 줄 값만 따로 들여쓴다.
function format(value: unknown, pad = ""): string {
  if (typeof value === "string") {
    const normalized = value.replace(/\r\n?/g, "\n").replaceAll("\t", "   ")
    const quoted = JSON.stringify(normalized).replace(/\p{Cc}/gu, "")
    if (!normalized.includes("\n")) return quoted
    const line = `\n${pad}  `
    // 이스케이프된 역슬래시 뒤의 n은 실제 줄바꿈이 아니다.
    const text = quoted.slice(1, -1).replace(/\\[\\n]/g, (pair) => (pair === "\\n" ? line : pair))
    return `"${line}${text}\n${pad}"`
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  const next = `${pad}  `
  const array = Array.isArray(value)
  const rows = array
    ? value.map((item) => format(item, next))
    : Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${format(item, next)}`)
  const body = rows.length ? `\n${next}${rows.join(`,\n${next}`)}\n${pad}` : ""
  return array ? `[${body}]` : `{${body}}`
}

export function preview(args: Started["args"]) {
  const body = format(args)
  // 헤더를 제외한 UTF-16 코드 단위로 자르므로 서로게이트 쌍도 나뉠 수 있다.
  const limit = 2000
  return body.length <= limit ? body : `${body.slice(0, limit)}[…${body.length - limit}ch elided…]`
}

export function approval(request: unknown, candidates: readonly Started[]): Started {
  if (
    !request ||
    typeof request !== "object" ||
    !("id" in request) ||
    typeof request.id !== "string" ||
    !/\S/.test(request.id) ||
    !("title" in request) ||
    typeof request.title !== "string"
  )
    throw new DesktopError("denied")

  const { id, title } = request
  const header = /^Allow tool: (desk_read|desk_change|desk_plan|desk_todo)\nArguments:\n/.exec(
    title,
  )
  if (
    !header ||
    !isDeepStrictEqual(request, {
      type: "extension_ui_request",
      id,
      method: "select",
      title,
      options: ["Approve", `Approve ${header[1]} for this session`, "Deny"],
      approval: true,
    })
  )
    throw new DesktopError("denied")

  const body = title.slice(header[0].length)
  let match: Started | undefined
  for (const candidate of candidates) {
    if (candidate.toolName !== header[1] || preview(candidate.args) !== body) continue
    if (match) throw new DesktopError("denied")
    match = candidate
  }
  if (!match) throw new DesktopError("denied")
  return match
}
