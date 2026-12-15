import type { IndexFlag } from "./flags"

type Entry = Pick<IndexFlag, "oid" | "mode">
type Difference = "added" | "deleted" | "modified" | "mode"
export type Changes = {
  staged?: Difference
  unstaged?: Exclude<Difference, "mode">
  untracked?: true
  blocked?: "unsupported" | "conflict"
}
function regular(mode: string) {
  return mode === "100644" || mode === "100755"
}

// null은 부재가 확인된 쪽, undefined는 검증하지 못한 쪽이다.
export function classify(
  head: Entry | null | undefined,
  index: IndexFlag | null | undefined,
  work: { oid: string } | null | undefined,
): Changes {
  if (index?.stage) return { blocked: "conflict" }
  if (
    head === undefined ||
    index === undefined ||
    work === undefined ||
    index?.skip ||
    index?.assume ||
    (head && !regular(head.mode)) ||
    (index && !regular(index.mode))
  )
    return { blocked: "unsupported" }
  if (index?.intent) return head || !work ? { blocked: "unsupported" } : { unstaged: "added" }
  const changes: Changes = {}
  if (!index) {
    if (head) changes.staged = "deleted"
    if (work) changes.untracked = true
    return changes
  }
  if (!head) changes.staged = "added"
  else if (head.oid !== index.oid) changes.staged = "modified"
  else if (head.mode !== index.mode) changes.staged = "mode"
  if (!work) changes.unstaged = "deleted"
  else if (index.oid !== work.oid) changes.unstaged = "modified"
  return changes
}
