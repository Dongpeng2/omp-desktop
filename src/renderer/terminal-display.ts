import type { Terminal } from "@xterm/xterm"

export function bindDisplay(
  term: Terminal,
  onKey: (text: string) => void,
  paste: (value: string) => void,
  onFrame?: (current: boolean) => void,
) {
  const { element, textarea, parser } = term
  const host = element?.parentElement
  const grid = element?.querySelector(".xterm-screen")
  if (!element || !textarea || !host || !grid) throw new Error("터미널 화면이 열리지 않았습니다.")
  const events = new AbortController()
  const capture = { capture: true, signal: events.signal }
  let revision = 0
  let seq = 0
  let parsed = 0
  let painted: number | undefined
  let paintedTop = -1
  let pending = 0
  let lost = false
  let closed = false

  // xterm의 onData에는 출력에 대한 응답과 합성 입력도 들어오므로 연결하지 않는다.
  for (const code of [0, 1, 2, 4, 8, 10, 11, 12, 52, 104, 110, 111, 112]) {
    parser.registerOscHandler(code, () => true)
  }
  parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true)
  for (const id of [
    { final: "c" },
    { prefix: ">", final: "c" },
    { final: "n" },
    { prefix: "?", final: "n" },
    { intermediates: "$", final: "p" },
    { prefix: "?", intermediates: "$", final: "p" },
    { final: "t" },
  ]) {
    parser.registerCsiHandler(id, () => true)
  }
  parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => params.includes(1004))

  const visible = () =>
    document.visibilityState === "visible" && host.isConnected && !host.hidden && !element.hidden

  const bounds = () => {
    if (!visible()) return
    const screen = grid.getBoundingClientRect()
    const pane = host.getBoundingClientRect()
    const left = Math.max(0, pane.left, screen.left)
    const top = Math.max(0, pane.top, screen.top)
    const right = Math.min(innerWidth, pane.right, pane.left + host.clientWidth, screen.right)
    const bottom = Math.min(innerHeight, pane.bottom, pane.top + host.clientHeight, screen.bottom)
    if (left < right && top < bottom) return { screen, left, top, right, bottom }
  }

  function paintedView() {
    if (closed || lost || pending || painted !== seq) return
    if (paintedTop === term.buffer.active.viewportY) return bounds()
  }

  function userInput(event: Event) {
    return (
      !closed &&
      visible() &&
      event.isTrusted &&
      event.target === textarea &&
      document.activeElement === textarea &&
      !term.options.disableStdin
    )
  }

  // Ctrl+C는 선택한 경우에만 복사다. 붙여넣기는 브라우저의 paste 이벤트에서만 받는다.
  element.addEventListener(
    "keydown",
    (event) => {
      if (event.isComposing || !event.ctrlKey || event.altKey || event.metaKey) return
      if (event.code === "KeyV" || (event.code === "KeyC" && term.hasSelection())) {
        event.stopPropagation()
      }
    },
    capture,
  )
  element.addEventListener(
    "paste",
    (event) => {
      event.stopImmediatePropagation()
      event.preventDefault()
      if (!userInput(event) || !paintedView()) return
      const text = event.clipboardData?.getData("text/plain")
      if (text) paste(text)
    },
    capture,
  )
  // Chromium can report an untrusted compositionend after real IME input. Only a
  // trusted composing input supplies text; the next real keystroke commits it.
  let composing = ""
  function commit(text = composing) {
    composing = ""
    if (!text) return
    if (/[\p{Cc}\u2028\u2029]/u.test(text)) {
      if (paintedView()) paste(text)
    } else onKey(text)
  }
  textarea.addEventListener(
    "blur",
    () => {
      composing = ""
    },
    capture,
  )
  textarea.addEventListener(
    "compositionstart",
    (e) => {
      if (userInput(e)) commit()
    },
    capture,
  )
  textarea.addEventListener(
    "compositionupdate",
    (e) => {
      if (userInput(e)) composing = e.data
    },
    capture,
  )
  textarea.addEventListener(
    "compositionend",
    (e) => {
      if (!userInput(e)) return
      commit(e.data)
    },
    capture,
  )
  term.onKey(({ key, domEvent }) => {
    if (!userInput(domEvent) || domEvent.isComposing || domEvent.keyCode === 229) return
    domEvent.preventDefault()
    commit()
    onKey(key)
  })
  textarea.addEventListener(
    "beforeinput",
    (e) => {
      if (!userInput(e) || e.isComposing || e.inputType !== "insertText" || !e.data) return
      e.preventDefault()
      commit()
      commit(e.data)
    },
    capture,
  )
  function refresh() {
    paintedTop = -1
    if (!pending && visible()) term.refresh(0, term.rows - 1)
  }
  function invalidate() {
    revision++
    painted = undefined
    if (term.hasSelection()) term.clearSelection()
    refresh()
  }
  document.addEventListener("visibilitychange", invalidate, { signal: events.signal })
  term.onRender(({ start, end }) => {
    if (!bounds()) return
    const current = !pending && start === 0 && end === term.rows - 1
    if (current) {
      // 파싱과 표시 사이에 고른 범위도 이전 화면을 보고 선택한 것이다.
      if (painted !== parsed && term.hasSelection()) term.clearSelection()
      painted = parsed
      paintedTop = term.buffer.active.viewportY
    }
    onFrame?.(current)
  })
  term.onResize(invalidate)
  term.buffer.onBufferChange(invalidate)
  term.onScroll(() => {
    // clear()도 스크롤 이벤트를 낸다. 기록을 단순히 위아래로 훑을 때는 선택을 보존한다.
    if (pending) return
    if (term.buffer.active.baseY === 0) invalidate()
    else refresh()
  })

  return {
    write(text: string, next: number, delivery: "ok" | "lost" | "closed", done: () => void) {
      if (closed) return
      if (delivery === "lost" || next !== seq + 1) lost = true
      if (delivery === "closed") {
        closed = true
        term.options.disableStdin = true
      }
      seq = next
      pending++
      term.write(text, () => {
        if (events.signal.aborted) return
        parsed = next
        pending--
        invalidate()
        done()
      })
    },
    invalidate,
    ready: () => !!paintedView(),
    resize(cols: number, rows: number) {
      term.resize(cols, rows)
    },
    selection() {
      const view = paintedView()
      if (!seq || !view) return
      const active = term.buffer.active
      const buffer = active.type
      const range = term.getSelectionPosition()
      if (!range) return
      const { start, end } = range
      const firstRow = start.y - active.viewportY
      const lastRow = end.y - active.viewportY
      if (
        firstRow < 0 ||
        lastRow < firstRow ||
        lastRow >= term.rows ||
        Math.min(start.x, end.x) < 0 ||
        Math.max(start.x, end.x) > term.cols
      )
        return
      // 고정 격자는 패널보다 넓거나 높을 수 있다. 양 끝뿐 아니라 중간 행도 모두 보여야 한다.
      const { screen, left, top, right, bottom } = view
      const dx = screen.width / term.cols
      const dy = screen.height / term.rows
      if (screen.top + dy * firstRow < top || screen.top + dy * (lastRow + 1) > bottom) return
      // getSelection()에는 화면에서 감춘 SGR 8 셀도 들어간다.
      const cell = active.getNullCell()
      for (let y = start.y; y <= end.y; y++) {
        const line = active.getLine(y)
        if (!line) return
        const first = y === start.y ? Math.min(start.x, end.x) : 0
        const last = y === end.y ? Math.max(start.x, end.x) : line.length
        if (screen.left + dx * first < left || screen.left + dx * last > right) return
        for (let x = first; x < last; x++) {
          if (!line.getCell(x, cell) || cell.isInvisible()) return
        }
      }
      const text = term.getSelection()
      const check = term.getSelectionPosition()
      if (
        !text ||
        !check ||
        start.x !== check.start.x ||
        start.y !== check.start.y ||
        end.x !== check.end.x ||
        end.y !== check.end.y ||
        text !== term.getSelection() ||
        buffer !== term.buffer.active.type
      ) {
        return
      }
      return { start, end, text, buffer, revision, seq }
    },
    dispose() {
      closed = true
      events.abort()
      term.dispose()
    },
  }
}
