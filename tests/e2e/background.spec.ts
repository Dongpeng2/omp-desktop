import { execFile } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, test } from "./desktop"

test("R14-AC1 X는 창만 숨기고 다시 열어도 같은 작업 화면을 보여준다", async ({ home }, info) => {
  const system = process.env.SystemRoot ?? "C:\\Windows"
  const stage = info.outputPath("visibility-step.txt")
  const show = join(home, "reopen.exe")
  if (process.platform === "win32") {
    // 소스 기록과 컴파일은 앱 시작 전 준비 기한을 공유한다.
    const signal = AbortSignal.timeout(5000)
    await writeFile(
      join(home, "Reopen.cs"),
      `using System;
using System.Runtime.InteropServices;
class Reopen {
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
  static int Main(string[] args) {
    ulong value;
    uint expected, pid;
    if (args.Length != 2 || !ulong.TryParse(args[0], out value) || !uint.TryParse(args[1], out expected)) return 1;
    var hwnd = new IntPtr(unchecked((long)value));
    if (GetWindowThreadProcessId(hwnd, out pid) == 0 || pid != expected) return 2;
    return ShowWindowAsync(hwnd, 5) ? 0 : 3; // SW_SHOW
  }
}`,
      { signal },
    )
    await promisify(execFile)(
      join(system, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      ["/nologo", "/noconfig", "/target:winexe", "/platform:x64", `/out:${show}`, "Reopen.cs"],
      {
        cwd: home,
        env: { SystemRoot: system, TEMP: home, TMP: home },
        signal,
        windowsHide: true,
      },
    )
  }
  const { stdout } = await promisify(execFile)(
    require("electron"),
    ["tests/e2e/visibility.cjs", `--user-data-dir=${home}`, "--lang=ko"],
    {
      timeout: 25000,
      env: {
        SystemRoot: system,
        WINDIR: system,
        PATH: join(system, "System32"),
        USERPROFILE: home,
        HOME: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        TEMP: home,
        TMP: home,
        PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
        TRAY_STEP: stage,
        TRAY_SHOW: show,
        LIVE: info.outputPath("live.png"),
        REOPENED: info.outputPath("reopened.png"),
        EXTERNAL: info.outputPath("external.png"),
        HTTP_PROXY: "http://127.0.0.1:1",
        HTTPS_PROXY: "http://127.0.0.1:1",
      },
    },
  ).catch(async (error) => {
    const last = await readFile(stage, "utf8").catch(() => "launch")
    throw new Error(
      `Visibility probe stopped at ${last} (${error.code ?? error.signal ?? "unknown"})`,
      { cause: error },
    )
  })
  expect(stdout).toContain("desktop visible again")
})

for (const settings of [true, false])
  test(
    "R14-AC2 외부 설정 파일을 보존하고 종료 실패를 한 번 알린다: " +
      (settings ? "설정" : "빈 화면"),
    async ({ home, launch }, info) => {
      const desktop = await launch(settings ? "en" : "ko")
      const page = await desktop.firstWindow()
      const main = await desktop.browserWindow(page)
      await main.evaluate((win) => win.setSize(640, 440))
      const button = page.getByRole("button", { name: settings ? "Settings" : "설정", exact: true })
      await expect(button).toBeVisible()
      if (settings) {
        await button.click()
        await expect(page.getByRole("searchbox")).toBeFocused()
      }
      const file = join(home, "settings.json")
      const other = JSON.stringify({ unsupported: 12 })
      await writeFile(file, other)
      await desktop.evaluate(({ app }) => {
        setImmediate(() => app.quit())
      })
      const container = settings ? page.getByRole("dialog") : page.getByRole("main")
      const alert = container
        .getByRole("alert")
        .filter({ hasText: settings ? "Window position" : "창 위치" })
      await expect(alert).toBeVisible()
      await expect(alert).toBeInViewport({ ratio: 1 })
      if (settings) await expect(page.getByRole("searchbox")).toBeFocused()
      await page.screenshot({ path: info.outputPath("cannot-save.png") })
      await page.keyboard.press("Tab")
      await expect(alert).toHaveCount(0)
      const closed = desktop.waitForEvent("close")
      await desktop.evaluate(({ app }) => {
        setImmediate(() => app.quit())
      })
      await closed
      expect(await readFile(file, "utf8")).toBe(other)
    },
  )
