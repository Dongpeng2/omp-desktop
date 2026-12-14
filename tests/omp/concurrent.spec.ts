import type { Page } from "playwright"
import { answer, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, test } from "./chat-fixture"

async function create(page: Page, name: string) {
  await button(page, "Local 세션 시작").click()
  await expect(page.getByRole("main")).toContainText("vllm/alpha")
  await button(page, "새 세션 메뉴").click()
  await page.getByRole("menuitem", { name: "이름 변경", exact: true }).click()
  const field = page.getByRole("textbox", { name: "세션 이름" })
  await field.fill(name)
  await field.press("Enter")
  await expect(button(page, name)).toHaveAttribute("aria-current", "true")
}

test("R03-AC3·4 / R16-AC5 같은 폴더에서 다섯 실제 OMP 작업의 초안·응답·개별 중단을 격리한다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(173_000)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const main = page.getByRole("main")
  const input = main.getByRole("textbox", { name: "메시지", exact: true })
  const log = main.getByRole("region", { name: "대화 이력" })
  const stop = button(page, "중단")
  const ready = button(page, "전송")
  const names = ["봄", "여름", "가을", "겨울", "새해"]
  const same = "같은 폴더에서 작업을 계속할까요?"
  const first = names[0] ?? ""
  for (const [i, name] of names.entries()) {
    if (i) await button(page, "새 작업").click()
    await create(page, name)
    await input.fill(name + " 질문")
    await expect(ready).toBeEnabled()
    await ready.click()
    if (i) {
      const panel = await prompt(app, same)
      const warning = panel.getByRole("alertdialog")
      await expect(warning).toContainText(first)
      await expect(warning).toContainText(name)
      await expect(warning).toContainText("Worktree")
      expect(chat.calls).toHaveLength(i)
      if (i === 1) {
        await answer(panel, "Local 계속", false)
        await expect(ready).toBeEnabled()
        await expect(input).toHaveValue(name + " 질문")
        expect(chat.calls).toHaveLength(1)
        await ready.click()
        await answer(await prompt(app, same), "Local 계속")
      } else await answer(panel, "Local 계속")
    }
    await expect.poll(() => chat.calls.length).toBe(i + 1)
    await expect(stop).toBeEnabled()
    chat.chunk(i, "조각:" + name)
    await expect(log).toContainText("조각:" + name)
    await input.fill(name + " 다음 초안")
  }
  for (const name of names) await expect(button(page, name)).toHaveAccessibleDescription(/^실행 중/)
  await page.screenshot({ path: info.outputPath("concurrent.png") })
  const latencies: number[] = []
  for (const [i, name] of names.entries()) {
    const at = performance.now()
    await button(page, name).click()
    await expect(input).toHaveValue(name + " 다음 초안")
    await expect(log).toContainText("조각:" + name)
    latencies.push(Math.round(performance.now() - at))
    await expect(stop).toBeEnabled()
    for (const other of names)
      if (other !== name) expect(await log.textContent()).not.toContain("조각:" + other)
    if (i === 2) {
      await stop.click()
      await expect(button(page, name)).toHaveAccessibleDescription(/^중단/)
      await expect.poll(() => chat.closed(i)).toBe(true)
      for (const [j, sibling] of names.entries()) if (j !== i) expect(chat.closed(j)).toBe(false)
    }
  }
  await info.attach("session-toggle-ms", {
    body: JSON.stringify(latencies),
    contentType: "application/json",
  })
  for (const [i, name] of names.entries()) if (i !== 2) chat.finish(i, " 끝:" + name)
  for (const [i, name] of names.entries()) {
    const entry = button(page, name)
    await expect(entry).toHaveAccessibleDescription(i === 2 ? /^중단/ : /^완료/)
    await entry.click()
    await expect(input).toHaveValue(name + " 다음 초안")
    if (i !== 2) await expect(log).toContainText("끝:" + name)
    else await expect(log).not.toContainText("끝:")
  }
  expect(chat.calls).toHaveLength(5)
  await page.screenshot({ path: info.outputPath("separate-outcomes.png") })
})
