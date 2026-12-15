import { settings } from "./settings-definitions"

// 목록과 대화 지원은 각각 검증한다. 버전만 같은 다른 실행본에 메뉴를 적용할 수 없다.
const sources = [
  {
    version: "19.6.0",
    sha256: "691bdc9e554988fdaa74b6337c2f3d7873742452505c7c18a799e71667b3f4a3",
    revision: "f8e5b80af1229795be26731e0904864a0090f3de",
  },
  {
    version: "19.6.1",
    sha256: "1404178962e67a778da5cbb4d83a4cae92e1e5cd56214caac8cd853fc1435107",
    revision: "5ab17fa19e9128932c8cf8a923704e82870fd913",
  },
]

export function settingsSource(build: { version?: string; sha256?: string }) {
  return sources.find(
    (source) => source.version === build.version && source.sha256 === build.sha256,
  )
}

export function findSettings(build: { version: string; sha256: string }, query: string) {
  const source = settingsSource(build)
  if (!source) return
  const term = query.trim().toLowerCase()
  return settings.filter((row) => {
    if (row.only && row.only !== source.version) return false
    return (
      !term ||
      row.id.toLowerCase().includes(term) ||
      row.ko.toLowerCase().includes(term) ||
      row.label.toLowerCase().includes(term) ||
      row.description?.toLowerCase().includes(term) ||
      row.choices?.some(([, label]) => label.toLowerCase().includes(term))
    )
  })
}
