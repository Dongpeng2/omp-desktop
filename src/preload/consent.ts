import { ipcRenderer } from "electron"
import { type ConsentPrompt, consentDelay, validToken } from "../shared/consent"
import { consentText } from "../shared/consent-text"

function get<T extends HTMLElement>(selector: string) {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error("Invalid confirmation layout")
  return element
}

function draftPreview(main: HTMLElement, text: string, ko: boolean) {
  const hidden = /[[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]--[\t\r\n]]/gv
  const locations: string[] = []
  let count = 0
  for (const match of text.matchAll(hidden)) {
    if (++count > 3) continue
    const code = match[0].codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")
    locations.push(`${match.index + 1}: ⟦U+${code}⟧`)
  }
  const preview = document.createElement("pre")
  preview.tabIndex = 0
  preview.setAttribute("role", "region")
  preview.ariaLabel = ko ? "편집본 원문 (읽기 전용)" : "Draft text (read-only)"
  if (count) {
    const warning = document.createElement("p")
    warning.id = "controls"
    const positions = locations.join(", ") + (count > locations.length ? ", …" : "")
    warning.textContent = ko
      ? `제어·방향 문자 ${count}개가 표시를 바꿀 수 있습니다. 위치(UTF-16): ${positions}`
      : `${count} control or invisible characters may change the display. Positions (UTF-16): ${positions}`
    main.append(warning)
    preview.setAttribute("aria-describedby", warning.id)
  }
  preview.textContent = text
  main.after(preview)
  document.addEventListener("keydown", (event) => {
    if (
      event.isTrusted &&
      event.ctrlKey &&
      event.code === "KeyA" &&
      !event.altKey &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.isComposing
    ) {
      event.preventDefault()
      preview.focus()
      document.getSelection()?.selectAllChildren(preview)
    }
  })
  document.addEventListener("copy", (event) => {
    if (!document.hasFocus() || document.hidden) return
    const selection = document.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (!preview.contains(range.commonAncestorContainer)) return
    // Selection.toString()은 표시된 텍스트다. 원문 노드의 범위에서 개행과 제어 문자까지 복사한다.
    event.preventDefault()
    event.clipboardData?.setData("text/plain", range.toString())
  })
  return preview
}

ipcRenderer.once("consent:show", (_event, data: ConsentPrompt) => {
  const { ko, id } = data
  document.documentElement.lang = ko ? "ko" : "en"
  document.documentElement.dataset.theme = data.theme
  const close = get<HTMLButtonElement>("#close")
  const cancel = get<HTMLButtonElement>("#cancel")
  const accept = get<HTMLButtonElement>("#accept")
  const main = get("main")
  const list = get("dl")
  const hint = get("#hint")
  close.ariaLabel = ko ? "닫기" : "Close"
  cancel.textContent = data.draftReview ? close.ariaLabel : ko ? "취소" : "Cancel"
  accept.textContent = data.action
  accept.classList.toggle("destructive", !!(data.destructive || data.draftDiscard))
  if (data.draftDiscard) accept.ariaKeyShortcuts = "Control+Shift+Delete"
  get("h1").textContent = data.title
  for (const field of data.fields) {
    const row = document.createElement("div")
    const label = document.createElement("dt")
    const value = document.createElement("dd")
    label.textContent = field.label
    const text =
      field.code === "terminal-input"
        ? field.value.split("\r").map(consentText).join(" ⟦Enter⟧\n")
        : consentText(field.value)
    value.textContent = field.multiline ? text.replaceAll("⟦U+000A⟧", "⟦U+000A⟧\n") : text
    if (field.code) value.className = "code"
    row.append(label, value)
    list.append(row)
  }
  get("#notice").textContent = data.notice ?? ""
  const text = data.draftReview?.text
  const preview = text !== undefined ? draftPreview(main, text, ko) : null
  let guidance = ""
  if (data.draftDiscard)
    guidance = ko ? "폐기 버튼에서 Ctrl+Shift+Delete" : "On Discard, press Ctrl+Shift+Delete."
  else if (text === "") guidance = ko ? "내용이 없는 편집본입니다." : "This draft is empty."
  else if (preview)
    guidance = ko ? "원문 전체 선택 Ctrl+A · 복사 Ctrl+C" : "Select all text Ctrl+A · Copy Ctrl+C"
  const secret = data.login ? document.createElement("input") : null
  if (secret) {
    const label = document.createElement("label")
    label.textContent = ko ? "세분화된 개인용 액세스 토큰" : "Fine-grained personal access token"
    secret.type = "password"
    secret.autocomplete = "off"
    secret.autocapitalize = "off"
    secret.spellcheck = false
    secret.addEventListener("input", update)
    secret.addEventListener("paste", (event) => {
      const text = event.clipboardData?.getData("text/plain")
      if (!text || !/^[A-Za-z0-9_]+$/.test(text)) {
        event.preventDefault()
        secret.value = ""
        update()
      }
    })
    secret.addEventListener("drop", (event) => event.preventDefault())
    label.append(secret)
    main.append(label)
  }

  let done = false
  let read = !!data.draftReview
  let armed = 0
  let focused = false
  let pointer: number | undefined
  let timer: number | undefined
  function visible() {
    return document.hasFocus() && !document.hidden
  }
  function update() {
    main.tabIndex = main.scrollHeight > main.clientHeight ? 0 : -1
    if (
      visible() &&
      main.clientHeight &&
      main.scrollHeight - main.scrollTop <= main.clientHeight + 1
    )
      read = true
    const invalid = !!secret && !validToken(secret.value)
    const message = !read
      ? ko
        ? "끝까지 확인해 주세요."
        : "Scroll to the end to review."
      : invalid
        ? secret?.value
          ? ko
            ? "토큰 형식을 확인하세요."
            : "Check the token format."
          : ko
            ? "토큰을 입력하세요."
            : "Enter a token."
        : guidance
    if (hint.textContent !== message) hint.textContent = message
    accept.disabled = done || !focused || !armed || !read || !visible() || invalid
  }
  function reset() {
    clearTimeout(timer)
    armed = 0
    focused = false
    pointer = undefined
    cancel.focus({ preventScroll: true })
    if (visible()) {
      timer = window.setTimeout(() => {
        focused = visible()
        update()
      }, consentDelay)
    }
    update()
  }
  function reply(action: "accept" | "cancel") {
    if (done || (action === "accept" && (accept.disabled || !visible()))) return
    done = true
    if (secret && action === "accept")
      ipcRenderer.send("consent:credential", id, armed, secret.value)
    else ipcRenderer.send("consent:reply", id, action, armed)
    if (secret) secret.value = ""
  }
  ipcRenderer.on("consent:arm", (_event, generation: number) => {
    if (visible()) {
      armed = generation
      update()
    }
  })
  window.addEventListener("focus", reset)
  if (data.draftReview || data.draftDiscard) {
    window.addEventListener("blur", () => reply("cancel"))
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) reply("cancel")
      else reset()
    })
  } else {
    window.addEventListener("blur", reset)
    document.addEventListener("visibilitychange", reset)
  }
  main.addEventListener("scroll", update)
  new ResizeObserver(update).observe(main)
  close.onclick = cancel.onclick = () => reply("cancel")
  accept.onpointerdown = (event) => {
    pointer =
      event.isTrusted && event.button === 0 && !accept.disabled ? event.pointerId : undefined
  }
  accept.onpointercancel = () => {
    pointer = undefined
  }
  accept.onclick = (event) => {
    if (
      event.isTrusted &&
      pointer !== undefined &&
      event instanceof PointerEvent &&
      pointer === event.pointerId
    )
      reply("accept")
    pointer = undefined
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") return reply("cancel")
    if (event.key === "Tab") {
      event.preventDefault()
      const items: HTMLElement[] = [close]
      if (main.tabIndex === 0) items.push(main)
      if (preview) items.push(preview)
      if (secret) items.push(secret)
      items.push(cancel)
      if (!accept.disabled) items.push(accept)
      const index = items.indexOf(document.activeElement as HTMLElement)
      items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length]?.focus()
    }
    if (event.target !== accept) return
    const discard = data.draftDiscard && event.key === "Delete" && event.ctrlKey && event.shiftKey
    if (event.key !== "Enter" && event.key !== " " && !discard) return
    event.preventDefault()
    if (
      event.isTrusted &&
      !event.repeat &&
      !event.isComposing &&
      !event.altKey &&
      !event.metaKey &&
      (data.draftDiscard ? discard && document.activeElement === accept : !event.ctrlKey)
    )
      reply("accept")
  })
  reset()
  const height = get("header").offsetHeight + main.scrollHeight + get("footer").offsetHeight
  ipcRenderer.send("consent:reply", id, "ready", height)
})
