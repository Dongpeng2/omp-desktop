import { ipcRenderer } from "electron"
import { type ConsentPrompt, consentDelay } from "../shared/consent"
import { consentText } from "../shared/consent-text"

function get<T extends HTMLElement>(selector: string) {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error("Invalid confirmation layout")
  return element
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
  cancel.textContent = ko ? "취소" : "Cancel"
  accept.textContent = data.action
  accept.classList.toggle("destructive", !!data.destructive)
  get("h1").textContent = data.title
  for (const field of data.fields) {
    const row = document.createElement("div")
    const label = document.createElement("dt")
    const value = document.createElement("dd")
    label.textContent = field.label
    value.textContent = consentText(field.value)
    if (field.code) value.className = "code"
    row.append(label, value)
    list.append(row)
  }
  get("#notice").textContent = data.notice ?? ""

  let done = false
  let read = false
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
    const message = read ? "" : ko ? "끝까지 확인해 주세요." : "Scroll to the end to review."
    if (hint.textContent !== message) hint.textContent = message
    accept.disabled = done || !focused || !armed || !read || !visible()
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
    ipcRenderer.send("consent:reply", id, action, armed)
  }
  ipcRenderer.on("consent:arm", (_event, generation: number) => {
    if (visible()) {
      armed = generation
      update()
    }
  })
  window.addEventListener("focus", reset)
  window.addEventListener("blur", reset)
  document.addEventListener("visibilitychange", reset)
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
      const items: HTMLElement[] = main.tabIndex === 0 ? [close, main, cancel] : [close, cancel]
      if (!accept.disabled) items.push(accept)
      const index = items.indexOf(document.activeElement as HTMLElement)
      items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length]?.focus()
    }
    if (event.target === accept && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault()
      if (
        event.isTrusted &&
        !event.repeat &&
        !event.isComposing &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey
      )
        reply("accept")
    }
  })
  reset()
  const height = get("header").offsetHeight + main.scrollHeight + get("footer").offsetHeight
  ipcRenderer.send("consent:reply", id, "ready", height)
})
