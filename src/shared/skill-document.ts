// YAML 복구나 이스케이프 해석 없이 읽을 수 있는 한 줄 값만 확인한다.
const simpleValue = /^(?:-?[\p{L}\p{N}._/\\](?:[^:#]|:(?=\S))*|'[^']*'|"[^"\\]*")$/u
const nonString = /^(?:true|false|null|-?(?:\.inf|\.nan|\.?\d[\d._e+-]*|0[ox][\da-f]+))$/i

export function inspectSkillDocument(text: string): "empty" | "separator" | "unknown" | "checked" {
  if (text === "") return "empty"
  if (/[\uFEFF\r]|^\s*<!--/.test(text)) return "unknown"
  if (!text.startsWith("---")) return "checked"

  const end = text.indexOf("\n---", 3)
  if (!text.startsWith("---\n") || end < 0 || (end + 4 < text.length && text[end + 4] !== "\n")) {
    return "unknown"
  }

  const keys = new Set<string>()
  let name = ""
  for (const line of text.slice(4, end).split("\n")) {
    if (!line) continue
    if (/<!--|[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(line)) return "unknown"
    const colon = line.indexOf(": ")
    if (colon < 0) return "unknown"
    const key = line.slice(0, colon)
    const value = line.slice(colon + 2).trim()
    if (!/^[a-z][a-z0-9_]*$/.test(key) || keys.has(key) || !simpleValue.test(value)) {
      return "unknown"
    }
    keys.add(key)
    if (key === "name") name = value
  }

  if (nonString.test(name)) return "unknown"
  return /[\\/]/.test(name) ? "separator" : "checked"
}
