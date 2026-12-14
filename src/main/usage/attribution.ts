import { DesktopError } from "../ipc"
import type { Measurement, Scan } from "./measurement"

export function attributable(
  source: Scan,
  parent?: { ompSessionId: string; source: Scan },
): Measurement[] {
  let copied = 0
  let parentIds: Set<string> | undefined
  if (source.parentSession !== undefined) {
    if (parent?.ompSessionId !== source.parentSession) throw new DesktopError("conflict")
    for (const row of source.entries) {
      const original = parent.source.entries[copied]
      if (row.identity !== original?.identity || row.rowHash !== original.rowHash) break
      copied++
    }
    const marker = source.entries[copied]
    if (!copied || marker?.activation !== true || marker.measurement !== undefined)
      throw new DesktopError("conflict")

    // 분기 뒤 부모에 추가된 행도 자식의 새 사용량으로 다시 나타날 수 없다.
    parentIds = new Set()
    for (const row of parent.source.entries) {
      if (parentIds.has(row.identity)) throw new DesktopError("conflict")
      parentIds.add(row.identity)
    }
  }
  const result: Measurement[] = []
  for (let i = copied; i < source.entries.length; i++) {
    const row = source.entries[i]
    if (!row || parentIds?.has(row.identity)) throw new DesktopError("conflict")
    if (row.measurement) result.push(row.measurement)
  }
  return result
}
