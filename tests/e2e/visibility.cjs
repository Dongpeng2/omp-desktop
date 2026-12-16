// Playwright forces foreground rendering even for hidden windows. Observe this process without CDP.
const assert = require("node:assert/strict")
const { execFile } = require("node:child_process")
const { promisify } = require("node:util")
const { once } = require("node:events")
const { app, nativeImage, nativeTheme, Tray } = require("electron")
const { writeFile } = require("node:fs/promises")
const { writeFileSync } = require("node:fs")
const step = (stage) => writeFileSync(process.env.TRAY_STEP, stage)

async function observe() {
  const [, win] = await once(app, "browser-window-created")
  step("window-created")
  const web = win.webContents
  await once(web, "did-finish-load")
  step("did-finish-load")
  await web.executeJavaScript(`new Promise(resolve=>{
  if(document.querySelector("footer.statusbar"))return resolve(true)
  const observer=new MutationObserver(()=>{if(document.querySelector("footer.statusbar")){observer.disconnect();resolve(true)}})
  observer.observe(document.body,{childList:true,subtree:true})
 })`)
  function visibility(hidden) {
    return web.executeJavaScript(`new Promise(resolve=>{
       const matches=()=>document.hidden===${hidden}
       if(matches())return resolve(true)
       document.addEventListener('visibilitychange',()=>resolve(matches()),{once:true})
       setTimeout(()=>resolve(false),2500)
    })`)
  }
  const shot = async (dest) => {
    assert.equal(await visibility(false), true, "Renderer not visible")
    assert.equal(
      await web.executeJavaScript(
        'document.querySelector("footer").getBoundingClientRect().height>0',
      ),
      true,
    )
    await writeFile(dest, (await web.capturePage()).toPNG())
  }
  await shot(process.env.LIVE)
  step("capture-live")
  // 실제 알림 영역과 창에 전달된 그림을 관찰한다. 두 Windows API는 원래대로 호출한다.
  if (process.platform === "win32") {
    const theme = nativeTheme.themeSource
    const windowIcon = win.setIcon
    const trayIcon = Tray.prototype.setImage
    let frame
    let tray
    win.setIcon = function (image) {
      frame = image
      return windowIcon.call(this, image)
    }
    Tray.prototype.setImage = function (image) {
      tray = image
      return trayIcon.call(this, image)
    }
    try {
      const initial = nativeTheme.shouldUseDarkColors
      for (const dark of [!initial, initial]) {
        const changed = once(nativeTheme, "updated")
        nativeTheme.themeSource = dark ? "dark" : "light"
        await changed
        const expected = nativeImage.createFromPath(
          require("node:path").resolve(
            __dirname,
            dark ? "../../src/main/mark-dark.png" : "../../src/main/mark.png",
          ),
        )
        assert.ok(!expected.isEmpty() && frame && tray, "Missing application mark")
        assert.ok(expected.toBitmap().equals(frame.toBitmap()), "Unexpected window mark")
        assert.ok(expected.toBitmap().equals(tray.toBitmap()), "Unexpected tray mark")
      }
    } finally {
      win.setIcon = windowIcon
      Tray.prototype.setImage = trayIcon
      nativeTheme.themeSource = theme
    }
  }
  const hidden = once(win, "hide")
  win.close()
  await hidden
  assert.equal(win.isDestroyed(), false)
  assert.equal(win.isVisible(), false)
  assert.equal(await visibility(true), true, "Renderer stayed visible")
  step("hidden")
  const shown = once(win, "show")
  app.emit("second-instance", {}, [], "", {})
  await shown
  assert.equal(win.isVisible(), true)
  await shot(process.env.REOPENED)
  step("capture-reopened")
  if (process.platform === "win32") {
    // The production launcher restores the marked HWND from a different process.
    const hidden = once(win, "hide")
    const hwnd = win.getNativeWindowHandle().readBigUInt64LE()
    win.close()
    await hidden
    assert.equal(await visibility(true), true, "Renderer stayed visible after relaunch")
    step("external-owner")
    await assert.rejects(
      promisify(execFile)(process.env.TRAY_SHOW, [String(hwnd), "0"], {
        timeout: 5000,
        windowsHide: true,
      }),
      { code: 2 },
    )
    assert.equal(win.isVisible(), false)
    assert.equal(await visibility(true), true, "Wrong owner restored the window")
    step("external-show")
    await promisify(execFile)(process.env.TRAY_SHOW, [String(hwnd), String(process.pid)], {
      timeout: 5000,
      windowsHide: true,
    })
    step("external-visibility")
    assert.equal(await visibility(false), true, "Native relaunch left the renderer hidden")
    assert.equal(win.isVisible(), true)
    step("external-capture")
    await shot(process.env.EXTERNAL)
  }
  step("quit")
  console.log("desktop visible again")
  app.quit()
}
observe().catch((error) => {
  if (error.code === "ERR_ASSERTION") step(error.message.split("\n")[0].slice(0, 120))
  console.error(error)
  app.exit(1)
})
require("../../out/main/index.js")
