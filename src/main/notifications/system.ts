import { Notification, type Tray } from "electron"
import type { delivery } from "./delivery"

// The portable balloon-click event carries no id. Never infer a source from the latest balloon.
export function windowsNotices(
  route: "Portable" | (() => boolean),
  tray: Tray,
  inbox: (id?: string) => void,
) {
  const active = new Map<string, Notification>()
  let balloon: string | undefined
  if (route === "Portable")
    tray.on("balloon-click", () => {
      if (balloon) inbox()
    })
  function clear(id?: string) {
    if (balloon && (!id || id === balloon)) {
      balloon = undefined
      tray.removeBalloon()
    }
    if (!id) {
      for (const key of active.keys()) clear(key)
      return
    }
    const notice = active.get(id)
    if (notice) {
      active.delete(id)
      notice.close()
    }
  }
  function show(id: string, options: NonNullable<ReturnType<typeof delivery>>) {
    if (route === "Portable") {
      tray.displayBalloon({
        title: options.title,
        content: options.body,
        noSound: options.silent,
        respectQuietTime: true,
        iconType: "none",
      })
      balloon = id
      return
    }
    if (active.has(id) || !Notification.isSupported() || !route()) return
    const notice = new Notification(options)
    const release = () => {
      if (active.get(id) === notice) active.delete(id)
    }
    notice.once("close", release)
    notice.once("failed", release)
    notice.once("click", () => {
      if (active.get(id) !== notice) return
      clear(id)
      inbox(id)
    })
    // The durable inbox, not Notification objects, owns older results.
    if (active.size >= 24) clear(active.keys().next().value)
    active.set(id, notice)
    try {
      notice.show()
    } catch (error) {
      release()
      throw error
    }
  }
  return { clear, show }
}
