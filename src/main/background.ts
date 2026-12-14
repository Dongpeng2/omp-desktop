import { app, type BrowserWindow, Menu, nativeImage, nativeTheme, Tray } from "electron"
import { DesktopError } from "./ipc"
import light from "./mark.png?inline"
import dark from "./mark-dark.png?inline"

function mark() {
  const image = nativeImage.createFromDataURL(nativeTheme.shouldUseDarkColors ? dark : light)
  if (image.isEmpty()) throw new DesktopError("io")
  return image
}
export function background(
  win: BrowserWindow,
  korean: () => boolean,
  bind?: (handle: Buffer, attach: boolean) => boolean,
) {
  const handle = win.getNativeWindowHandle()
  if (bind && !bind(handle, true)) throw new DesktopError("io")
  const tray = new Tray(mark())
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
  function icon() {
    tray.setImage(mark())
  }
  const menu = (ko: boolean) =>
    Menu.buildFromTemplate([
      { label: ko ? "OMP Desktop 열기" : "Open OMP Desktop", click: reveal },
      { type: "separator" },
      { label: ko ? "종료" : "Quit", click: () => app.quit() },
    ])
  tray.on("right-click", () => tray.popUpContextMenu(menu(korean())))
  tray.on("click", reveal)
  nativeTheme.on("updated", icon)
  app.on("second-instance", reveal)
  win.once("closed", () => {
    nativeTheme.off("updated", icon)
    app.off("second-instance", reveal)
    tray.destroy()
  })
  return {
    reveal,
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
