import type { Terminal } from "@xterm/xterm"

export function bindDisplay(
  term: Terminal,
  onKey: (text: string) => void,
  paste: (value: string) => void,
) {
  const { element, textarea, parser } = term
  if (!element || !textarea) throw new Error("터미널 화면이 열리지 않았습니다.")
  const events = new AbortController()
  const capture = { capture: true, signal: events.signal }
  let revision = 0
  let seq = 0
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

  function userInput(event: Event) {
    return (
      !closed &&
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
      if (!userInput(event)) return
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
    if (/[\p{Cc}\u2028\u2029]/u.test(text)) paste(text)
    else onKey(text)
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
  function invalidate() {
    revision++
    if (term.hasSelection()) term.clearSelection()
  }
  term.onResize(invalidate)
  term.buffer.onBufferChange(invalidate)
  term.onScroll(() => {
    // clear()도 스크롤 이벤트를 낸다. 기록을 단순히 위아래로 훑을 때는 선택을 보존한다.
    if (!pending && term.buffer.active.baseY === 0) invalidate()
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
        const frame = term.onRender(() => {
          frame.dispose()
          invalidate()
          pending--
          done()
        })
        // 스크롤 밖의 줄이나 제어열뿐인 출력은 xterm이 렌더를 생략할 수 있다.
        term.refresh(0, 0)
      })
    },
    invalidate,
    resize(cols: number, rows: number) {
      term.resize(cols, rows)
    },
    selection() {
      if (closed || lost || pending || !seq) return
      const active = term.buffer.active
      const buffer = active.type
      const range = term.getSelectionPosition()
      if (!range) return
      const { start, end } = range
      // getSelection()에는 화면에서 감춘 SGR 8 셀도 들어간다.
      const cell = active.getNullCell()
      for (let y = start.y; y <= end.y; y++) {
        const line = active.getLine(y)
        if (!line) return
        const first = y === start.y ? Math.min(start.x, end.x) : 0
        const last = y === end.y ? Math.max(start.x, end.x) : line.length
        for (let x = first; x < last; x++) {
          if (line.getCell(x, cell)?.isInvisible()) return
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
