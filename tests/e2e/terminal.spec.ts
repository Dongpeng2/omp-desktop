import type { ChildProcess } from "node:child_process"
import { appendFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ElectronApplication } from "playwright"
import { chooseFolder } from "../omp/actions"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"
import { typeShell } from "./terminal"

test("R08-AC4·5 확인한 CMD 한 탭의 실제 경로와 접기·다시 열기, 명령 실행과 종료 취소", async ({
  home,
  launch,
}, info) => {
  test.setTimeout(80000)
  const { root, app, page, panel, shell } = await singleShell(launch, home)
  await expect(panel).toBeVisible()
  await page.screenshot({ path: info.outputPath("terminal-empty.png") })
  await expect(shell).toBeEnabled({ timeout: 6500 })
  await shell.selectOption("cmd")
  const open = panel.getByRole("button", { name: "새 터미널" })
  await open.click()
  const check = await prompt(app, "터미널을 열까요?")
  expect(await field(check, "시작 폴더").textContent()).toBe(root)
  await expect(field(check, "셸")).toHaveText("CMD")
  await answer(check, "터미널 열기", false)
  await expect(panel.getByRole("tab")).toHaveCount(0)
  await open.click()
  await answer(await prompt(app, "터미널을 열까요?"), "터미널 열기")
  const input = panel
    .getByRole("tabpanel", { name: "CMD · 1" })
    .locator("textarea.xterm-helper-textarea")
  await expect(input).toBeEnabled({ timeout: 18000 })
  await expect(panel.locator(".xterm-rows:visible")).toContainText("terminal-work")
  await expect(input).toBeFocused()
  const path = join(root, "direct.txt")
  await typeShell(app, page, "echo DIRECT>direct.txt")
  await page.keyboard.press("Enter")
  await expect.poll(() => readFile(path, "utf8").catch(() => undefined)).toBe("DIRECT\r\n")
  await page.keyboard.press("Control+Backquote")
  await expect(panel).toBeHidden()
  await page.keyboard.press("Control+Backquote")
  await expect(panel.locator(".xterm-rows:visible")).toContainText("direct.txt")
  await page.screenshot({ path: info.outputPath("terminal-cmd.png") })
  await panel.getByRole("button", { name: "명령 관리" }).click()
  const edit = page.getByRole("dialog", { name: "터미널 명령" })
  await edit.getByRole("textbox", { name: "이름" }).fill("작업 확인")
  await edit.getByRole("textbox", { name: "명령" }).fill("echo SHORTCUT>voluntary.txt")
  await edit.getByRole("button", { name: "저장", exact: true }).click()
  await expect(edit).toBeHidden()
  const saved = join(root, "voluntary.txt")
  const run = panel.getByRole("button", { name: "작업 확인", exact: true })
  await run.click()
  const first = await prompt(app, "명령을 실행할까요?")
  await expect(field(first, "탭")).toHaveText("CMD · 1")
  await expect(field(first, "명령")).toHaveText("echo SHORTCUT>voluntary.txt")
  await answer(first, "실행", false)
  await expect(stat(saved)).rejects.toMatchObject({ code: "ENOENT" })
  await run.click()
  await answer(await prompt(app, "명령을 실행할까요?"), "실행")
  await expect.poll(() => readFile(saved, "utf8").catch(() => undefined)).toBe("SHORTCUT\r\n")
  const close = panel.getByRole("button", { name: "탭 닫기", exact: true })
  await close.click()
  await answer(await prompt(app, "터미널을 닫을까요?"), "탭 닫기", false)
  await expect(input).toBeEnabled()
  await close.click()
  await answer(await prompt(app, "터미널을 닫을까요?"), "탭 닫기")
  await expect(panel.getByRole("tab")).toHaveCount(0)
})

async function singleShell(launch: (lang?: string) => Promise<ElectronApplication>, home: string) {
  const root = join(home, "terminal-work")
  await mkdir(root)
  const app = await launch()
  const page = await app.firstWindow()
  await chooseFolder(app, root)
  await page.getByRole("button", { name: "폴더 추가", exact: true }).click()
  await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
  await expect(page.getByRole("button", { name: "신뢰 철회" })).toBeVisible()
  await page.keyboard.press("Control+Backquote")
  const panel = page.getByRole("region", { name: "터미널", exact: true })
  const shell = panel.getByRole("combobox", { name: "셸" })
  const tabs = panel.getByRole("tab")
  const live = panel.getByRole("tabpanel")
  async function open(id: string) {
    await expect(shell).toBeEnabled({ timeout: 9500 })
    await shell.selectOption(id)
    await panel.getByRole("button", { name: "새 터미널" }).click()
    await answer(await prompt(app, "터미널을 열까요?"), "터미널 열기")
    await expect(live.locator("textarea.xterm-helper-textarea")).toBeFocused({ timeout: 16000 })
    await expect(live.locator(".xterm-rows")).toContainText("terminal-work", { timeout: 14000 })
  }
  return { app, page, panel, shell, tabs, live, root, open }
}

test("R08-AC4 셸 재조회에 실패해도 종료 코드와 탭을 닫은 뒤 다시 확인할 방법이 남는다", async ({
  home,
  launch,
}, info) => {
  const { app, page, panel, root, open, tabs, shell } = await singleShell(launch, home)
  await open("cmd")
  await typeShell(app, page, "exit 17")
  await page.keyboard.press("Enter")
  const stopped = panel.getByText("셸 종료 · 코드 17", { exact: true })
  await expect(stopped).toBeVisible({ timeout: 14000 })
  await page.keyboard.press("Control+Backquote")
  await expect(panel).toBeHidden()
  const moved = root + "-moved"
  await rename(root, moved)
  await page.keyboard.press("Control+Backquote")
  const alert = panel.getByRole("alert")
  const retry = alert.getByRole("button", { name: "다시 확인" })
  await expect(retry).toBeVisible()
  await expect(alert).toContainText("폴더 신뢰와 실제 경로를 다시 확인하세요.")
  await panel.screenshot({ path: info.outputPath("shell-moved.png") })
  await expect(stopped).toBeVisible()
  await panel.getByRole("button", { name: "탭 닫기", exact: true }).click()
  await expect(tabs).toHaveCount(0)
  await panel.screenshot({ path: info.outputPath("shell-stopped-closed.png") })
  await expect(alert).toContainText("폴더 신뢰와 실제 경로를 다시 확인하세요.")
  await expect(panel.getByRole("button", { name: "새 터미널" })).toBeDisabled()
  await rename(moved, root)
  await retry.click()
  await expect(shell).toBeEnabled({ timeout: 9500 })
  await expect(alert).toHaveCount(0)
  await expect(tabs).toHaveCount(0)
})
test("R08-AC4 접힌 터미널은 출력 창 8개를 넘겨도 트레이에서 정상 종료한다", async ({
  home,
  launch,
}, info) => {
  test.setTimeout(65000)
  const { app, page, panel, root, live, open } = await singleShell(launch, home)
  const log = join(root, "build.log")
  await writeFile(log, "BUILD READY\r\n")
  await open("powershell")
  // 호스팅 Windows의 Management 자동 로드 대신 PowerShell의 기본 .NET 스트림을 쓴다.
  // 쓰기와 동시에 읽을 수 있게 하고 마지막 줄의 일부는 다음 변경까지 남겨 둔다.
  await typeShell(
    app,
    page,
    [
      "$r=[IO.StreamReader]::new([IO.File]::Open(($pwd.Path+'\\build.log'),'Open','Read','ReadWrite'))",
      "$watch=[IO.FileSystemWatcher]::new($pwd.Path,'build.log')",
      "$tail=''",
      "for(;;){$tail+=$r.ReadToEnd();$i=$tail.LastIndexOf([char]10)+1;" +
        "if($i){$out=$tail.Substring(0,$i);$tail=$tail.Substring($i);" +
        "if($out.EndsWith('EOF'+[Environment]::NewLine)){[Console]::Write($out.Remove($i-5));exit 23};" +
        "[Console]::Write($out)};$null=$watch.WaitForChanged('Changed',250)}",
    ].join(";"),
  )
  await page.keyboard.press("Enter")
  await expect(live.locator(".xterm-rows")).toContainText("BUILD READY")
  await panel.getByRole("button", { name: "터미널 숨기기" }).click()
  await expect(panel).toBeHidden()
  await expect(page.locator(".terminal-pane")).toBeHidden()

  // 실제 출력만 집계한다. 수신 확인이나 표시 상태는 앱이 처리한다.
  const stream = await page.evaluateHandle(() => {
    const observed = { chunks: 0, lost: false }
    const stop = window.desktop.terminal.onOutput((event) => {
      if (event.type !== "data") return
      observed.chunks++
      if (event.delivery === "lost") observed.lost = true
    })
    return { observed, stop }
  })
  const lines = Array.from(
    { length: 1600 },
    (_, i) =>
      `PASS module-${i} checked dependencies, generated declarations and verified local build artifacts\r\n`,
  )
  await appendFile(log, lines.join(""))
  await expect
    .poll(() => stream.evaluate(({ observed }) => observed.chunks), { timeout: 12000 })
    .toBeGreaterThan(8)

  const main = await app.browserWindow(page)
  await main.evaluate((w) => w.close())
  // Playwright의 Chromium 시작 옵션은 문서 가시성을 유지한다. Windows 창 자체가 숨었는지 확인한다.
  await expect.poll(() => main.evaluate((w) => w.isVisible())).toBe(false)
  await appendFile(log, "BUILD FINISHED\r\nEOF\r\n")
  const status = page.locator(".term-deck [role=status]")
  await expect(status).toHaveText("셸 종료 · 코드 23", { timeout: 14000 })
  expect(await stream.evaluate(({ observed }) => observed.lost)).toBe(false)
  await stream.evaluate(({ stop }) => stop())
  await main.evaluate((w) => w.show())
  await expect.poll(() => main.evaluate((w) => w.isVisible())).toBe(true)
  await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("visible")
  await expect(panel).toBeHidden()
  await page.keyboard.press("Control+Backquote")
  await expect(panel.getByRole("status")).toHaveText("셸 종료 · 코드 23")
  await expect(live.locator(".xterm-rows")).toContainText("BUILD FINISHED")
  await expect(live.locator(".xterm-rows")).toContainText("PASS module-1599")
  await expect(live).toHaveAttribute("aria-busy", "false")
  await page.screenshot({ path: info.outputPath("terminal-hidden-exit.png") })
  const finish = live.locator(".xterm-rows > div").filter({ hasText: "BUILD FINISHED" })
  await expect(finish).toBeInViewport({ ratio: 0.94 })
  const visibleText = () =>
    finish.evaluate((row) => {
      const pane = row.closest("[role=tabpanel]")
      if (!pane) return false
      const rect = pane.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(row)
      const text = range.getBoundingClientRect()
      return (
        text.height > 0 &&
        text.width > 0 &&
        text.top >= rect.top &&
        text.bottom <= rect.top + pane.clientHeight &&
        text.left >= rect.left &&
        text.right <= rect.left + pane.clientWidth
      )
    })
  await expect.poll(visibleText).toBe(true)
  await main.evaluate((w) => w.setSize(800, 530))
  await expect.poll(visibleText).toBe(true)
  await page.screenshot({ path: info.outputPath("terminal-final-compact.png") })
})

test("R08-AC4 복수 탭은 키 조합·한글 확정·여러 줄 입력·종료 승인을 섞지 않는다", async ({
  home,
  launch,
}, info) => {
  test.setTimeout(85000)
  const { app, page, tabs, live, root, open, shell } = await singleShell(launch, home)
  await open("cmd")
  const cmd = live.locator(".xterm-rows")
  await typeShell(app, page, "chcp 65001")
  await page.keyboard.press("Enter")
  await expect(cmd).toContainText("65001")
  await page.keyboard.type("echo ")
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Input.imeSetComposition", { text: "취소", selectionStart: 2, selectionEnd: 2 })
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 })
  await cdp.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 })
  await cdp.send("Input.imeSetComposition", { text: "한글", selectionStart: 2, selectionEnd: 2 })
  await cdp.send("Input.insertText", { text: "한글" })
  await cdp.detach()
  await page.keyboard.type(">compose.txt")
  await page.keyboard.press("Enter")
  await expect
    .poll(() => readFile(join(root, "compose.txt"), "utf8").catch(() => undefined))
    .toBe("한글\r\n")
  await expect(cmd).toContainText("compose.txt")
  // The file appears before CMD paints its next prompt. Paste needs the acknowledged frame.
  await expect(cmd).toHaveText(/compose\.txt\s*[^>]*terminal-work>\s*$/)
  await expect(live).toHaveAttribute("aria-busy", "false")
  await expect(live.locator("textarea")).toBeFocused()
  const lines = "echo FIRST>first.txt\necho SECOND>second.txt\n"
  await page.keyboard.insertText(lines)
  const check = await prompt(app, "터미널에 붙여넣을까요?")
  expect(await field(check, "붙여넣을 내용").textContent()).toBe(
    lines.replaceAll("\n", " ⟦Enter⟧\n"),
  )
  await expect(check.getByRole("alertdialog")).toContainText(
    "줄바꿈마다 명령이 실행될 수 있습니다.",
  )
  await expect(field(check, "탭")).toHaveText("CMD · 1")
  await check.screenshot({ path: info.outputPath("terminal-paste.png") })
  await answer(check, "붙여넣기", false)
  await expect(stat(join(root, "first.txt"))).rejects.toMatchObject({ code: "ENOENT" })
  await expect(live.locator("textarea")).toBeFocused()
  await page.keyboard.insertText(lines)
  await answer(await prompt(app, "터미널에 붙여넣을까요?"), "붙여넣기")
  for (const n of ["first", "second"])
    await expect
      .poll(() => readFile(join(root, n + ".txt"), "utf8").catch(() => undefined))
      .toBe(n.toUpperCase() + "\r\n")
  await open("powershell")
  await expect(tabs).toHaveText(["CMD · 1", "Windows PowerShell · 2"])
  await typeShell(
    app,
    page,
    "'SECOND' | ForEach-Object { [IO.File]::WriteAllText(($pwd.Path+'\\from-ps.txt'), $_+[Environment]::NewLine) }",
  )
  await page.keyboard.press("Enter")
  await expect
    .poll(() => readFile(join(root, "from-ps.txt"), "utf8").catch(() => undefined), {
      timeout: 12500,
    })
    .toBe("SECOND\r\n")
  await tabs.last().press("ArrowLeft")
  await expect(live).toHaveAccessibleName("CMD · 1")
  await expect(cmd).toContainText("compose.txt")
  await expect(cmd).not.toContainText(/ForEach-Object|from-ps\.txt/)
  await expect(shell).toBeEnabled()
  await page.screenshot({ path: info.outputPath("terminal-tabs.png") })
  await page.getByRole("button", { name: "신뢰 철회", exact: true }).click()
  const revoke = await prompt(app)
  await revoke.screenshot({ path: info.outputPath("terminal-revoke.png") })
  await answer(revoke, "철회", true)
  await answer(await prompt(app, "실행 중인 터미널을 닫을까요?"), "터미널 닫기", false)
  await expect(page.getByRole("button", { name: "신뢰 철회" })).toBeEnabled()
  await expect(tabs).toHaveCount(2)
  // 수신 확인이나 재확인 없이 이 창에 전달되는 종료 결과만 센다.
  const exits = await page.evaluateHandle(() => {
    const counts = { exitsClosed: 0, exitsLost: 0, exitsPending: 0 }
    const stop = window.desktop.terminal.onOutput((event) => {
      if (event.type !== "exit") return
      if (event.delivery === "pending") counts.exitsPending++
      else if (event.delivery === "lost") counts.exitsLost++
      else counts.exitsClosed++
    })
    return () => {
      stop()
      return counts
    }
  })
  const main = await app.browserWindow(page)
  await main.evaluate((w) => w.close())
  await expect.poll(() => main.evaluate((w) => w.isVisible())).toBe(false)
  await expect(tabs).toHaveCount(2)
  await app.evaluate(({ app }) => app.quit())
  const closing = await prompt(app, "실행 중인 터미널을 닫을까요?")
  await expect(field(closing, "CMD · 1")).toHaveText(root)
  await expect(field(closing, "Windows PowerShell · 2")).toHaveText(root)
  await closing.screenshot({ path: info.outputPath("terminal-exit.png") })
  await answer(closing, "터미널 닫기", false)
  await expect(tabs).toHaveCount(2)
  await expect.poll(() => main.evaluate((w) => w.isVisible())).toBe(true)
  const child = app.process()
  // 두 탭 결합 이후의 도우미만 관찰한다. 별도 프로세스나 재확인을 시작하지 않는다.
  const replies = await app.evaluateHandle(({ app }) => {
    const counts = { observers: 0, empty: 0, held: 0, incomplete: 0, reasons: [] as number[] }
    const channel = process.getBuiltinModule("node:diagnostics_channel").channel("child_process")
    function observe(value: unknown) {
      const { process: child } = value as { process: ChildProcess }
      child.once("spawn", () => {
        if (!child.spawnfile.endsWith("\\terminal-job.exe")) return
        counts.observers++
        let reply = ""
        let invalid = false
        let reason = ""
        child.stderr?.on("data", (part: Buffer) => {
          if (reason.length + part.length > 3) invalid = true
          else reason += part.toString("latin1")
        })
        child.stdout?.on("data", (part) => {
          if (invalid) return
          const prefix = reply + part
          if ("EMPTY\n".startsWith(prefix) || "HELD\n".startsWith(prefix)) reply = prefix
          else invalid = true
        })
        child.once("close", (code) => {
          if (reason && !/^([13567]|[24][12][1-5])$/.test(reason)) invalid = true
          if (!invalid && code === 0 && !reason && reply === "EMPTY\n") counts.empty++
          else if (!invalid && code === 0 && reply === "HELD\n") {
            counts.held++
            counts.reasons.push(Number(reason))
          } else counts.incomplete++
        })
      })
    }
    channel.subscribe(observe)
    app.quit()
    return () => {
      channel.unsubscribe(observe)
      return counts
    }
  })
  const exit = app.waitForEvent("close")
  await answer(await prompt(app, "실행 중인 터미널을 닫을까요?"), "터미널 닫기")
  try {
    await exit
  } catch (error) {
    try {
      const state = {
        windows: app.windows().length,
        exitCodePresent: Number(child.exitCode !== null),
        signalPresent: Number(child.signalCode !== null),
        pageClosed: Number(page.isClosed()),
        tabs: -1,
        warning: -1,
        exitsClosed: -1,
        exitsLost: -1,
        exitsPending: -1,
        observers: -1,
        empty: -1,
        held: -1,
        incomplete: -1,
      }
      if (!state.pageClosed) {
        const visible = page.locator(
          ".term-tabs [role=tab]:visible, .persistence-warning[role=alert]:visible",
        )
        const probe = visible.evaluateAll((items) => {
          // -1: 확인 불가, 0: 경고 없음, 1–3: system, save, busy
          const messages = [
            "저장하지 않은 작업이 있어 Windows 종료를 보류했습니다. 작업을 확인한 뒤 트레이에서 종료하세요.",
            "창 위치를 저장하지 못했습니다. 설정 원본은 유지됩니다. 저장하지 않고 종료하려면 트레이에서 다시 종료하세요.",
            "작업 정리를 마치지 못했습니다. 입력과 실행 중인 작업을 확인한 뒤 다시 종료하세요.",
          ]
          let tabs = 0
          let warning = 0
          for (const item of items) {
            if (item.matches("[role=tab]")) {
              tabs++
              continue
            }
            const index = messages.indexOf(item.textContent ?? "")
            if (index >= 0) warning = index + 1
            else if (!warning) warning = -1
          }
          return { tabs, warning }
        })
        const timeout = Promise.withResolvers<null>()
        const timer = setTimeout(timeout.resolve, 250, null)
        const observations = [
          probe,
          exits.evaluate((take) => take()),
          replies.evaluate((take) => take()),
        ].map((read) =>
          read.then(
            (result) => Object.assign(state, result),
            () => undefined,
          ),
        )
        await Promise.race([Promise.all(observations), timeout.promise])
        clearTimeout(timer)
      }
      console.error("R14-AC2", state)
    } catch {
      // 관측이나 출력 실패로 원래 종료 오류를 가리지 않는다.
    }
    throw error
  }
})

test("R08-AC4·5 / R14 강제 종료는 셸 자식까지 회수하고 원래 탭과 권한을 복원하지 않는다", async ({
  launch,
  home,
}, info) => {
  test.setTimeout(85000)
  const { app, page, open, root } = await singleShell(launch, home)
  await open("cmd")
  const childPath = join(root, "owned.txt")
  await typeShell(
    app,
    page,
    "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -NoProfile -Command \"[IO.File]::WriteAllText(($pwd.Path+'\\owned.txt'),$PID);[Threading.Thread]::Sleep(90000)\"",
  )
  await page.keyboard.press("Enter")
  const pid = async () => Number(await readFile(childPath, "utf8").catch(() => ""))
  await expect.poll(pid, { timeout: 17000 }).toBeGreaterThan(0)
  const child = await pid()
  expect(process.kill(child, 0)).toBe(true)
  const exit = app.waitForEvent("close")
  expect(process.kill(await app.evaluate(() => process.pid), "SIGKILL")).toBe(true)
  await exit
  await expect
    .poll(
      () => {
        try {
          process.kill(child, 0)
          return true
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ESRCH") return false
          throw e
        }
      },
      { timeout: 14000 },
    )
    .toBe(false)
  const next = await launch("en")
  const visible = await next.firstWindow()
  await next.evaluate(({ BrowserWindow, nativeTheme }) => {
    nativeTheme.themeSource = "dark"
    BrowserWindow.getAllWindows()[0]?.setSize(640, 440)
  })
  const terminal = visible.getByRole("region", { name: "Terminal", exact: true })
  await expect(visible.getByRole("navigation")).toBeVisible()
  if (!(await terminal.isVisible())) await visible.keyboard.press("Control+Backquote")
  await expect(terminal).toBeVisible()
  await expect(terminal.getByRole("tab")).toHaveCount(0)
  const pending = terminal.getByRole("alert")
  await expect(pending).toContainText(root)
  await expect(pending).toContainText("CMD")
  const add = terminal.getByRole("button", { name: "New terminal", exact: true })
  await expect(add).toBeDisabled()
  await visible.screenshot({ path: info.outputPath("terminal-recover.png") })
  await pending.getByRole("button", { name: "Recheck" }).press("Enter")
  await expect(pending).toHaveCount(0)
  await expect(add).toBeEnabled()
  await expect(terminal.getByRole("tab")).toHaveCount(0)
  await visible.screenshot({ path: info.outputPath("terminal-cleared.png") })
})

test("R08-AC4·5 Git Bash와 CMD는 선택한 폴더에서만 입력을 받고 신뢰를 철회하면 해당 버퍼를 비운다", async ({
  home,
  launch,
}, info) => {
  test.setTimeout(90000)
  const { app, page, panel, tabs, root, live, open, shell } = await singleShell(launch, home)
  const next = join(home, "shell-second")
  await mkdir(next)
  await open("cmd")
  await typeShell(app, page, "echo ONLY_FIRST")
  await page.keyboard.press("Enter")
  const nav = page.getByRole("navigation")
  await chooseFolder(app, next)
  await nav.getByRole("button", { name: "폴더 추가", exact: true }).click()
  await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
  await expect(tabs).toHaveCount(0)
  await expect(shell).toBeEnabled({ timeout: 10000 })
  await shell.selectOption("git-bash")
  await panel.getByRole("button", { name: "새 터미널" }).click()
  const permit = await prompt(app, "터미널을 열까요?")
  await expect(field(permit, "시작 폴더")).toHaveText(next)
  await expect(permit.locator("main")).toContainText("시작 크기")
  await permit.screenshot({ path: info.outputPath("terminal-grid.png") })
  await answer(permit, "터미널 열기")
  const focus = live.locator("textarea.xterm-helper-textarea")
  await expect(focus).toBeFocused({ timeout: 18000 })
  await typeShell(app, page, "echo SECOND >second.txt")
  await page.keyboard.press("Enter")
  await expect
    .poll(() => readFile(join(next, "second.txt"), "utf8").catch(() => ""), { timeout: 10000 })
    .toContain("SECOND")
  await expect(stat(join(root, "second.txt"))).rejects.toMatchObject({ code: "ENOENT" })
  await expect(live).not.toContainText("ONLY_FIRST")
  await nav.getByRole("button", { name: "terminal-work", exact: true }).click()
  await expect(tabs).toHaveText(["CMD · 1"])
  await expect(focus).toBeFocused()
  await expect(live).toContainText("ONLY_FIRST")
  await typeShell(app, page, "echo FIRST >first.txt")
  await page.keyboard.press("Enter")
  await expect
    .poll(() => readFile(join(root, "first.txt"), "utf8").catch(() => ""))
    .toContain("FIRST")
  await expect(stat(join(next, "first.txt"))).rejects.toMatchObject({ code: "ENOENT" })
  await page.getByRole("button", { name: "신뢰 철회", exact: true }).click()
  await answer(await prompt(app, "프로젝트 신뢰를 철회할까요?"), "철회")
  const close = await prompt(app, "실행 중인 터미널을 닫을까요?")
  await expect(field(close, "CMD · 1")).toHaveText(root)
  await expect(close.locator("main")).not.toContainText(next)
  await answer(close, "터미널 닫기")
  await expect(nav).toContainText("신뢰 필요")
  await expect(tabs).toHaveCount(0)
  await expect(panel).not.toContainText("ONLY_FIRST")
  await nav.getByRole("button", { name: /terminal-work/ }).click()
  await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
  await expect(page.getByRole("button", { name: "신뢰 철회", exact: true })).toBeEnabled()
  await expect(tabs).toHaveCount(0)
  await nav.getByRole("button", { name: "shell-second", exact: true }).click()
  await expect(tabs).toHaveText(["Git Bash · 2"])
  await expect(focus).toBeFocused()
  const grid = live.locator(".xterm-screen")
  await expect(panel.getByRole("status")).toContainText(/고정 · \d+ × \d+/)
  const original = await grid.boundingBox()
  expect(original?.width).toBeGreaterThan(540)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  await expect(live).toHaveCSS("overflow", "auto")
  await expect.poll(() => live.evaluate((pane) => pane.scrollWidth > pane.clientWidth)).toBe(true)
  const compact = await grid.boundingBox()
  expect(compact?.width).toBe(original?.width)
  expect(compact?.height).toBe(original?.height)
  await page.screenshot({ path: info.outputPath("terminal-bash.png") })
  await typeShell(app, page, "exit 7")
  await page.keyboard.press("Enter")
  await expect(panel.getByRole("status")).toContainText("코드 7", { timeout: 13000 })
  await page.screenshot({ path: info.outputPath("terminal-bash-ended.png") })
})

test("R08-AC4·5 150% Git Bash가 좁은 패널에서 커서와 전체 명령을 보존한다", async ({
  home,
  launch,
}, info) => {
  test.setTimeout(90000)
  const { app, page, root, panel, shell, live } = await singleShell(
    () => launch("ko", {}, 1.5),
    home,
  )
  expect(await page.evaluate(() => devicePixelRatio)).toBeCloseTo(1.5)
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1536, 960),
  )
  await expect.poll(() => panel.evaluate((el) => el.clientWidth)).toBeGreaterThan(690)
  await expect(shell).toBeEnabled({ timeout: 9000 })
  await shell.selectOption("git-bash")
  await panel.getByRole("button", { name: "새 터미널" }).click()
  await answer(await prompt(app, "터미널을 열까요?"), "터미널 열기")
  const input = live.locator("textarea.xterm-helper-textarea")
  await expect(input).toBeFocused({ timeout: 18000 })
  await expect(live.locator(".xterm-rows")).toContainText("bash-")
  await app.evaluate(({ BrowserWindow, nativeTheme }) => {
    nativeTheme.themeSource = "dark"
    BrowserWindow.getAllWindows()[0]?.setSize(640, 440)
  })
  await expect.poll(() => live.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  const command = "echo this-key-sequence-starts-at-column-one > typed.txt"
  const cursor = live.locator(".xterm-rows .xterm-cursor")
  await expect(cursor).toBeVisible()
  await expect
    .poll(() =>
      cursor.evaluate((caret, count) => {
        const grid = caret.closest(".xterm-screen")?.getBoundingClientRect()
        const pane = caret.closest("[role=tabpanel]")
        const cell = caret.getBoundingClientRect()
        if (!grid || !pane || !cell.width) return null
        const end = cell.left - grid.left + (count + 1) * cell.width
        return {
          compact: window.innerWidth <= 640 && pane.clientWidth > 0,
          scrollable: pane.scrollWidth > pane.clientWidth,
          oneLine: end < grid.width,
          crossesViewport: end > pane.clientWidth,
        }
      }, command.length),
    )
    .toEqual({ compact: true, scrollable: true, oneLine: true, crossesViewport: true })
  await typeShell(app, page, command)
  await expect.poll(() => live.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0)
  await expect
    .poll(() =>
      cursor.evaluate((caret) => {
        const pane = caret.closest("[role=tabpanel]")
        const row = caret.closest(".xterm-rows > div")
        if (!pane || !row) return false
        const rect = pane.getBoundingClientRect(),
          cell = caret.getBoundingClientRect()
        const prefix = document.createRange()
        prefix.setStart(row, 0)
        prefix.setEndBefore(caret)
        if (!prefix.toString().endsWith("typed.txt")) return false
        return (
          cell.left - cell.width >= rect.left - 1 &&
          cell.top >= rect.top - 1 &&
          cell.right <= rect.left + pane.clientWidth + 1 &&
          cell.bottom <= rect.top + pane.clientHeight + 1
        )
      }),
    )
    .toBe(true)
  await page.screenshot({ path: info.outputPath("terminal-scale.png") })
  await page.keyboard.press("Enter")
  await expect
    .poll(() => readFile(join(root, "typed.txt"), "utf8").catch(() => ""))
    .toMatch(/^this-key-sequence-starts-at-column-one\r?\n$/)
  await expect.poll(() => live.evaluate((el) => el.scrollLeft)).toBeLessThan(100)
  await panel.getByRole("button", { name: "명령 관리" }).click()
  const edit = page.getByRole("dialog", { name: "터미널 명령" })
  await edit.getByRole("textbox", { name: "이름" }).fill("입력 확인")
  await edit.getByRole("textbox", { name: "명령" }).fill("echo VERIFIED > button.txt")
  await edit.getByRole("button", { name: "저장", exact: true }).click()
  await expect(edit).toBeHidden()
  await expect(stat(join(root, "button.txt"))).rejects.toMatchObject({ code: "ENOENT" })
  await panel.getByRole("button", { name: "입력 확인", exact: true }).click()
  const confirm = await prompt(app, "명령을 실행할까요?")
  await expect(field(confirm, "탭")).toHaveText("Git Bash · 1")
  await answer(confirm, "실행")
  await expect
    .poll(() => readFile(join(root, "button.txt"), "utf8").catch(() => ""))
    .toMatch(/^VERIFIED\r?\n$/)
  await page.screenshot({ path: info.outputPath("terminal-button.png") })
  await panel.getByRole("button", { name: "탭 닫기", exact: true }).click()
  await answer(await prompt(app, "터미널을 닫을까요?"), "탭 닫기")
  await expect(panel.getByRole("tab")).toHaveCount(0)
})
