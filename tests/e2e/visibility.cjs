// Playwright forces foreground rendering even for hidden windows. Observe this process without CDP.
const assert = require("node:assert/strict")
const { execFile } = require("node:child_process")
const { promisify } = require("node:util")
const { once } = require("node:events")
const { app } = require("electron")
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
    step("external-show")
    await promisify(execFile)(
      require("node:path").join(
        process.env.SystemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `
      Add-Type -Name Win -Namespace Tray -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd,int n); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint id);'
      $handle=[IntPtr]::new([long]${hwnd}); $owner=[uint32]0
      if(![Tray.Win]::GetWindowThreadProcessId($handle,[ref]$owner) -or $owner -ne ${process.pid} -or ![Tray.Win]::ShowWindowAsync($handle,5)){exit 1}
    `,
      ],
    )
    assert.equal(await visibility(false), true, "Native relaunch left the renderer hidden")
    assert.equal(win.isVisible(), true)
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
