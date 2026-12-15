import { settingVersion } from "./runtime-api"
import { settings } from "./settings-definitions"

export function findSettings(version: string, query: string) {
  if (!settingVersion.safeParse(version).success) return
  const term = query.trim().toLowerCase()
  return settings.filter((row) => {
    if (row.only && row.only !== version) return false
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
