type Phase =
  | "prepare"
  | "checkpoint"
  | "finish-checkpoint"
  | "publish"
  | "acknowledge"
  | "change-owner"
  | "collision"
  | "lookup"
  | "rollback"
  | "old-rows"
  | "verify-original"
  | "verify-backup"
  | "build"
  | "copy"
  | "boot"
  | "wait-create"
  | "read-created"
  | "wait-data"
  | "read-bound"
  | "wait-go"
  | "stop-writer"
  | "wait-close"
  | "reopen"
  | "assertion-failed"
  | "writer-failed"

// 첫 종료 신호 이후에는 정리 중에 뒤늦게 끝난 단계로 기록을 덮지 않는다.
export function failurePhases(first: Phase, signal?: AbortSignal) {
  const times: [Phase, number][] = []
  let current: Phase | undefined = first
  let started = performance.now()
  function next(phase?: Phase) {
    if (!current) return
    const now = performance.now()
    times.push([current, Math.round(now - started)])
    started = now
    current = phase
  }
  const finish = () => next()
  signal?.addEventListener("abort", finish, { once: true })
  function report() {
    finish()
    try {
      console.error("[phase] " + times.map(([label, ms]) => `${label}=${ms}ms`).join(" "))
    } catch {
      // 진단을 쓸 수 없어도 최초 오류가 시험 결과에 남아야 한다.
    }
  }
  return { next, finish, report }
}
