export type Measurement = {
  sourceKey: string
  rowHash: string
  measuredAt: number
  provider: string | null
  model: string | null
  api: string | null
  outcome: "completed" | "aborted" | "error" | "unknown"
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  cost: number | null
  currency: string | null
}

export type Cursor = { offset: number; hash: string }
export type Scan = {
  parentSession?: string
  cursor: Cursor
  entries: { identity: string; rowHash: string; measurement?: Measurement; activation?: true }[]
}
