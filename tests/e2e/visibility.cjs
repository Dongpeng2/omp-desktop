// Playwright forces foreground rendering even for hidden windows. Observe this process without CDP.
const assert = require("node:assert/strict")
const { execFile } = require("node:child_process")
const { promisify } = require("node:util")
const { once } = require("node:events")
const { app } = require("electron")
const { writeFile } = require("node:fs/promises")

async function observe() {
  const [, win] = await once(app, "browser-window-created")
  const web = win.webContents
  await once(web, "did-finish-load")
  await web.executeJavaScript(`new Promise(resolve=>{
  if(document.querySelector("footer.statusbar"))return resolve(true)
  const observer=new MutationObserver(()=>{if(document.querySelector("footer.statusbar")){observer.disconnect();resolve(true)}})
  observer.observe(document.body,{childList:true,subtree:true})
 })`)
  const shot = async (dest) => {
    assert.equal(await web.executeJavaScript("document.hidden"), false)
    assert.equal(
      await web.executeJavaScript(
        'document.querySelector("footer").getBoundingClientRect().height>0',
      ),
      true,
    )
    await writeFile(dest, (await web.capturePage()).toPNG())
  }
  await shot(process.env.LIVE)
  const hidden = once(win, "hide")
  win.close()
  await hidden
  assert.equal(win.isDestroyed(), false)
  assert.equal(win.isVisible(), false)
  assert.equal(await web.executeJavaScript("document.hidden"), true)
  const shown = once(win, "show")
  app.emit("second-instance", {}, [], "", {})
  await shown
  assert.equal(win.isVisible(), true)
  await shot(process.env.REOPENED)
  if (process.platform === "win32") {
    // The production launcher restores the marked HWND from a different process.
    const hidden = once(win, "hide")
    const hwnd = win.getNativeWindowHandle().readBigUInt64LE()
    win.close()
    await hidden
    assert.equal(await web.executeJavaScript("document.hidden"), true)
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
    const visible = await web.executeJavaScript(`new Promise(resolve=>{
     if(!document.hidden)return resolve(true)
     document.addEventListener('visibilitychange',()=>resolve(!document.hidden),{once:true})
     setTimeout(()=>resolve(false),2500)
    })`)
    assert.equal(visible, true, "Native relaunch left the renderer hidden")
    assert.equal(win.isVisible(), true)
    await shot(process.env.EXTERNAL)
  }
  console.log("desktop visible again")
  app.quit()
}
observe().catch((error) => {
  console.error(error)
  app.exit(1)
})
require("../../out/main/index.js")
