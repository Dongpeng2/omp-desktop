const interval = 30 * 60 * 1000

// 타이머는 경과 시간 기준이다. 벽시계는 절전 복귀 때 놓친 조회만 판단한다.
export function updateClock(check: () => void) {
  let due: number
  let timer: ReturnType<typeof setTimeout> | undefined
  function tick() {
    clearTimeout(timer)
    due = Date.now() + interval
    timer = setTimeout(tick, interval)
    check()
  }
  tick()
  return {
    resume() {
      if (timer && Date.now() >= due) tick()
    },
    stop() {
      clearTimeout(timer)
      timer = undefined
    },
  }
}
