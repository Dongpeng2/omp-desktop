import { DesktopError } from "../ipc"
import type { Measurement } from "./measurement"

type Row = Measurement & { sessionId: string; projectId: string }

export type Subtotal = {
  count: number
  incomplete: number
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  total: number | null
  cost: number | null
  currency: string | null
  unknownCosts: number
  aborted: number
  failed: number
}

export type Totals = {
  all: Subtotal
  sessions: Array<Subtotal & { sessionId: string }>
  projects: Array<Subtotal & { projectId: string }>
  providers: Array<Subtotal & { provider: string | null }>
}

function empty(): Subtotal {
  return {
    count: 0,
    incomplete: 0,
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    total: null,
    cost: null,
    currency: null,
    unknownCosts: 0,
    aborted: 0,
    failed: 0,
  }
}

function bucket<K>(groups: Map<K, Subtotal>, key: K) {
  let group = groups.get(key)
  if (!group) {
    group = empty()
    groups.set(key, group)
  }
  return group
}

const tokens = ["input", "output", "cacheRead", "cacheWrite"] as const
const evidence = [
  "rowHash",
  "measuredAt",
  "provider",
  "model",
  "api",
  "outcome",
  ...tokens,
  "cost",
  "currency",
] as const

function validate(row: Row) {
  if (!Number.isSafeInteger(row.measuredAt)) throw new DesktopError("invalid")
  if (
    row.cost !== null &&
    (!Number.isFinite(row.cost) || row.cost < 0 || row.cost > Number.MAX_SAFE_INTEGER)
  ) {
    throw new DesktopError("invalid")
  }
  for (const key of tokens) {
    const value = row[key]
    if (value !== null && (!Number.isSafeInteger(value) || value < 0))
      throw new DesktopError("invalid")
  }
}

function add(group: Subtotal, row: Row, mixed: Set<Subtotal>) {
  group.count++
  if (row.outcome === "aborted") group.aborted++
  if (row.outcome === "error") group.failed++
  if (row.cost === null || !row.currency || mixed.has(group)) {
    group.unknownCosts++
  } else if (group.currency !== null && group.currency !== row.currency) {
    mixed.add(group)
    group.currency = null
    group.cost = null
    group.unknownCosts = group.count
  } else {
    const cost = group.cost ?? 0
    // 큰 금액부터 빼야 한계값에서 작은 소수 금액이 반올림으로 사라지지 않는다.
    if (Math.min(cost, row.cost) > Number.MAX_SAFE_INTEGER - Math.max(cost, row.cost)) {
      throw new DesktopError("invalid")
    }
    group.currency = row.currency
    group.cost = cost + row.cost
  }
  let incomplete = false
  for (const key of tokens) {
    const value = row[key]
    if (value === null) {
      incomplete = true
      continue
    }
    group[key] = (group[key] ?? 0) + value
    group.total = (group.total ?? 0) + value
  }
  if (incomplete) group.incomplete++
}

export function totals(rows: Iterable<Row>): Totals {
  const all = empty()
  const mixed = new Set<Subtotal>()
  const sessions = new Map<
    string,
    { projectId: string; sources: Map<string, Row>; group: Subtotal }
  >()
  const projects = new Map<string, Subtotal>()
  const providers = new Map<string | null, Subtotal>()
  for (const row of rows) {
    let session = sessions.get(row.sessionId)
    if (!session) {
      session = { projectId: row.projectId, sources: new Map(), group: empty() }
      sessions.set(row.sessionId, session)
    }
    if (session.projectId !== row.projectId) throw new DesktopError("conflict")
    const previous = session.sources.get(row.sourceKey)
    if (previous) {
      for (const key of evidence) {
        if (previous[key] !== row[key]) throw new DesktopError("conflict")
      }
      continue
    }
    validate(row)
    session.sources.set(row.sourceKey, row)
    add(all, row, mixed)
    // 토큰은 모두 음수가 아니므로 각 부분합도 전체 합계를 넘지 않는다.
    if (all.total !== null && !Number.isSafeInteger(all.total)) throw new DesktopError("invalid")
    add(session.group, row, mixed)
    add(bucket(projects, row.projectId), row, mixed)
    add(bucket(providers, row.provider), row, mixed)
  }
  return {
    all,
    sessions: Array.from(sessions, ([sessionId, { group }]) => ({ sessionId, ...group })),
    projects: Array.from(projects, ([projectId, group]) => ({ projectId, ...group })),
    providers: Array.from(providers, ([provider, group]) => ({ provider, ...group })),
  }
}
