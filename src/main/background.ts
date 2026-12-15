import { app, type BrowserWindow, Menu, nativeImage, nativeTheme, Tray } from "electron"
import { DesktopError } from "./ipc"
import light from "./mark.png?inline"
import dark from "./mark-dark.png?inline"
import { windowsNotices } from "./notifications/system"

function mark() {
  const image = nativeImage.createFromDataURL(nativeTheme.shouldUseDarkColors ? dark : light)
  if (image.isEmpty()) throw new DesktopError("io")
  return image
}
export function background(
  win: BrowserWindow,
  korean: () => boolean,
  bind?: (handle: Buffer, attach: boolean) => boolean,
  openInbox?: (id: string | null) => void,
  route?: Parameters<typeof windowsNotices>[0],
) {
  const handle = win.getNativeWindowHandle()
  if (bind && !bind(handle, true)) throw new DesktopError("io")
  const image = mark()
  win.setIcon(image)
  const tray = new Tray(image)
  tray.setToolTip("OMP Desktop")
  let generation = 0
  let hidden: number | undefined
  const reveal = () => {
    hidden = undefined
    if (win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    const modal = win.getChildWindows().find((child) => child.isModal() && child.isVisible())
    ;(modal ?? win).focus()
  }
  // The launcher can show our HWND, but only Electron can resume the renderer.
  const showWindow = 0x0018
  if (process.platform === "win32")
    win.hookWindowMessage(showWindow, (show, reason) => {
      if (!hidden || show.readBigUInt64LE() !== 1n || reason.readBigUInt64LE() !== 0n) return
      const requested = hidden
      setImmediate(() => {
        if (hidden === requested && !win.isDestroyed() && !win.isMinimized()) reveal()
      })
    })
  let unread = 0
  function count(n: number) {
    unread = n
    tray.setToolTip(
      unread ? "OMP Desktop · " + (korean() ? `읽지 않음 ${n}개` : `${n} unread`) : "OMP Desktop",
    )
  }
  function inbox(id: string | null = null) {
    reveal()
    setImmediate(() => {
      if (
        win.isDestroyed() ||
        !win.isVisible() ||
        !win.isFocused() ||
        win.isMinimized() ||
        win.getChildWindows().some((child) => child.isVisible() && child.isModal())
      )
        return
      openInbox?.(id)
    })
  }
  function icon() {
    const current = mark()
    win.setIcon(current)
    tray.setImage(current)
    count(unread)
  }
  const menu = (ko: boolean) =>
    Menu.buildFromTemplate([
      { label: ko ? "OMP Desktop 열기" : "Open OMP Desktop", click: reveal },
      ...(openInbox
        ? [
            {
              label: (ko ? "알림함 열기" : "Open notifications") + (unread ? ` (${unread})` : ""),
              click: () => inbox(),
            },
          ]
        : []),
      { type: "separator" },
      { label: ko ? "종료" : "Quit", click: () => app.quit() },
    ])
  tray.on("right-click", () => tray.popUpContextMenu(menu(korean())))
  tray.on("click", reveal)
  nativeTheme.on("updated", icon)
  const notices = route ? windowsNotices(route, tray, inbox) : undefined
  app.on("second-instance", reveal)
  win.once("closed", () => {
    nativeTheme.off("updated", icon)
    app.off("second-instance", reveal)
    notices?.clear()
    tray.destroy()
  })
  return {
    reveal,
    count,
    notices,
    inbox,
    hide() {
      hidden = ++generation
      win.hide()
    },
    unmark() {
      hidden = undefined
      if (process.platform === "win32") win.unhookWindowMessage(showWindow)
      bind?.(handle, false)
    },
  }
}
