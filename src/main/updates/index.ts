import { type BrowserWindow, powerMonitor, safeStorage } from "electron"
import { desktopUpdateApi, updateSnapshot, updatesChanged } from "../../shared/updates"
import type { bindWindow } from "../ipc"
import type { Preferences } from "../preferences"
import { AccountStore } from "./accounts"
import { updateClock } from "./clock"
import { DesktopUpdates, type Distribution } from "./desktop"
import { OmpUpdates } from "./omp"

export function bindUpdates(
  win: BrowserWindow,
  url: string,
  handle: ReturnType<typeof bindWindow>,
  ko: () => boolean,
  preferences: Preferences,
  version: string,
  accountDirectory: string | undefined,
  distribution?: Distribution,
) {
  let revision = 0
  function snapshot() {
    return { revision, desktop: desktop.state, omp: omp.state, recovered: distribution?.recovered }
  }
  function changed() {
    revision++
    if (
      !win.isDestroyed() &&
      !win.webContents.isDestroyed() &&
      win.webContents.mainFrame.url === url
    )
      win.webContents.send(updatesChanged, updateSnapshot.parse(snapshot()))
  }
  let store: AccountStore | undefined
  try {
    if (accountDirectory) store = new AccountStore(accountDirectory, safeStorage)
  } catch {
    /* 별도 인증 영역이 없어도 OMP는 확인한다. */
  }
  const desktop = new DesktopUpdates(
    win,
    ko,
    version,
    preferences.current.settings.updateChannel,
    store,
    distribution,
    changed,
  )
  const omp = new OmpUpdates(changed)
  async function result(request: Promise<void>) {
    await request
    return snapshot()
  }
  handle(desktopUpdateApi.state, snapshot)
  handle(desktopUpdateApi.check, () => result(desktop.check()))
  handle(desktopUpdateApi.accounts, () => desktop.accounts())
  handle(desktopUpdateApi.select, ({ login }) => result(desktop.select(login)))
  handle(desktopUpdateApi.login, () => result(desktop.login()))
  handle(desktopUpdateApi.issue, () => desktop.issue())
  handle(desktopUpdateApi.disconnect, () => result(desktop.disconnect()))
  handle(desktopUpdateApi.update, ({ releaseId }) => result(desktop.update(releaseId)))
  if (!accountDirectory) return { desktop, omp }
  const clock = updateClock(() => {
    void desktop.check()
    void omp.check()
  })
  powerMonitor.on("resume", clock.resume)
  win.once("closed", () => {
    powerMonitor.off("resume", clock.resume)
    clock.stop()
    desktop.close()
    omp.select(undefined)
  })
  return { desktop, omp }
}
