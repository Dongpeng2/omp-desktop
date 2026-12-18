import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, test } from "./environment"

test("R06-AC5 확인을 누른 뒤에만 두 범위의 이름과 설명을 읽고 거절 시 이전 결과를 비운다", async ({
  launch,
  workspace,
  agent,
  ompEnv,
}, info) => {
  const app = await launch("ko", { ...ompEnv, NODE_USE_ENV_PROXY: "1" }, 1)
  const page = await connect(app, workspace)
  const win = await app.browserWindow(page)
  await win.evaluate((w) => w.setSize(1536, 960))
  await win.dispose()
  expect(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio])).toEqual([
    1536, 960, 1,
  ])
  const local = join(workspace, ".omp", "agents")
  const profile = join(agent, "agents")
  await button(page, "설정").click()
  const dialog = page.getByRole("dialog", { name: "설정", exact: true })
  await dialog.getByRole("combobox", { name: "테마" }).selectOption("light")
  await dialog.getByRole("button", { name: "에이전트", exact: true }).click()
  const scan = dialog.getByRole("button", { name: "에이전트 정의 확인", exact: true })
  await expect(scan).toBeEnabled()
  await expect(dialog).toContainText("최대 5초")
  const injected = await page.evaluate(async () => {
    try {
      // @ts-expect-error 렌더러가 잘못된 경로를 건네도 preload에서 거절한다.
      await window.desktop.runtime.agentDefinitions({ path: "forbidden.md" })
      return "accepted"
    } catch (e) {
      return String(e).includes("invalid") ? "invalid" : "other"
    }
  })
  expect(injected).toBe("invalid")
  await scan.click()
  await expect(dialog).toContainText("정의가 없습니다")
  for (const root of [local, profile]) {
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" })
    await mkdir(root, { recursive: true })
  }
  const raw = (description: string, body: string) =>
    `---\nname: reviewer\ndescription: '${description}'\ntools: []\n---\n${body}`
  const plain = '프로젝트 합성 본문\r\n\t<a href="#">링크</a> [기록](#) **검토**'
  const source = raw("검토 의견을 정리합니다.", `${plain}\u202e\u200b\u001b`)
  const one = join(local, "private-filename.md")
  const other = join(profile, "global.md")
  await writeFile(one, source)
  await writeFile(other, raw('<a href="#">기본 검토</a>', "사용자 합성 본문"))
  const refresh = dialog.getByRole("button", { name: "새로고침", exact: true })
  await refresh.click()
  await expect(dialog.getByText("reviewer", { exact: true })).toHaveCount(2)
  await expect(dialog).toContainText("검토 의견을 정리합니다.")
  await expect(dialog).toContainText('<a href="#">기본 검토</a>')
  await expect(dialog.getByRole("link")).toHaveCount(0)
  await expect(dialog).toContainText("우선할 수 있습니다")
  await expect(dialog).not.toContainText(/private-filename|global\.md|합성 본문/)
  await dialog.screenshot({ path: info.outputPath("agent-scopes.png") })
  const view = button(page, "본문 보기 · 프로젝트 · reviewer")
  const hide = button(page, "본문 숨기기 · 프로젝트 · reviewer")
  await expect(view).toBeEnabled()
  await view.click()
  const confirm = await prompt(app, "정의 본문을 열까요?")
  const consent = confirm.getByRole("alertdialog")
  await expect(consent).toContainText("reviewer")
  await expect(consent).toContainText("프로젝트")
  await expect(consent).toContainText("민감")
  await expect(consent).not.toContainText(/private-filename|global\.md|합성 본문|[a-f0-9]{64}/i)
  await expect(dialog).not.toContainText("합성 본문")
  await confirm.bringToFront()
  await expect.poll(() => confirm.evaluate(() => document.hasFocus())).toBe(true)
  await expect(button(confirm, "취소")).toBeFocused()
  await expect(button(confirm, "본문 보기")).toBeEnabled()
  await confirm.screenshot({ path: info.outputPath("agent-consent.png") })
  await answer(confirm, "본문 보기")
  const body = dialog.getByRole("region", { name: "본문 · 프로젝트 · reviewer" })
  await expect(body).toBeVisible()
  expect(await body.textContent()).toBe(`${plain}⟦U+202E⟧⟦U+200B⟧⟦U+001B⟧`)
  await expect(body.locator("a, strong")).toHaveCount(0)
  await expect(dialog).not.toContainText(
    /private-filename|global\.md|사용자 합성 본문|[a-f0-9]{64}/i,
  )
  await expect(hide).toHaveAttribute("aria-expanded", "true")
  await dialog.screenshot({ path: info.outputPath("agent-open.png") })
  await hide.click()
  await expect(dialog).not.toContainText("합성 본문")
  await expect(view).toHaveAttribute("aria-expanded", "false")

  const userView = button(page, "본문 보기 · 사용자 · reviewer")
  await userView.click()
  const userConsent = await prompt(app, "정의 본문을 열까요?")
  await expect(userConsent.getByRole("alertdialog")).toContainText("사용자")
  await answer(userConsent, "본문 보기")
  await expect(dialog).toContainText("사용자 합성 본문")
  await expect(dialog).not.toContainText("프로젝트 합성 본문")
  await view.click()
  const cancel = await prompt(app, "정의 본문을 열까요?")
  await expect(dialog).not.toContainText("합성 본문")
  await expect(userView).toBeDisabled()
  await answer(cancel, "본문 보기", false)
  await expect(view).toBeEnabled()
  await expect(dialog).not.toContainText("합성 본문")
  await expect(dialog.getByRole("alert")).toHaveCount(0)

  await view.press("Enter")
  const stale = await prompt(app, "정의 본문을 열까요?")
  await writeFile(other, raw("다른 범위에서 변경됨", "변경된 합성 본문"))
  await answer(stale, "본문 보기")
  await expect(dialog.getByRole("alert")).toContainText("바뀌었습니다")
  await expect(dialog.getByRole("listitem")).toHaveCount(0)
  await expect(dialog).not.toContainText(/합성 본문|private-filename|global\.md|[a-f0-9]{64}/i)
  const retry = dialog.getByRole("button", { name: "다시 시도" })
  await expect(retry).toBeFocused()
  await dialog.screenshot({ path: info.outputPath("agent-stale.png") })
  await retry.press("Enter")
  await expect(dialog).toContainText("다른 범위에서 변경됨")
  await view.click()
  await answer(await prompt(app, "정의 본문을 열까요?"), "본문 보기")
  await expect(body).toBeVisible()
  await writeFile(one + ":unlisted", "추가 스트림")
  await refresh.click()
  await expect(dialog.getByRole("alert")).toContainText("확인할 수 없는")
  await expect(dialog.getByText("reviewer", { exact: true })).toHaveCount(0)
  await expect(dialog).not.toContainText("합성 본문")
  await dialog.screenshot({ path: info.outputPath("agent-blocked.png") })
  await rm(one + ":unlisted")
  await retry.click()
  await expect(dialog.getByText("reviewer", { exact: true })).toHaveCount(2)
  await view.click()
  await answer(await prompt(app, "정의 본문을 열까요?"), "본문 보기")
  await expect(body).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog).not.toBeVisible()
  await button(page, "설정").click()
  await dialog.getByRole("button", { name: "에이전트", exact: true }).click()
  await expect(scan).toBeEnabled()
  await expect(dialog.getByRole("listitem")).toHaveCount(0)
  await expect(dialog).not.toContainText("합성 본문")
  expect(await readFile(one, "utf8")).toBe(source)
})

test("R06-AC5 영어 최소 창의 중복·형식 오류·긴 정의와 재시도", async ({
  launch,
  workspace,
  agent,
  ompEnv,
}, info) => {
  const app = await launch("ko", { ...ompEnv, NODE_USE_ENV_PROXY: "1" }, 1.5)
  const page = await connect(app, workspace)
  await button(page, "설정").click()
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  const win = await app.browserWindow(page)
  await win.evaluate((w) => w.setSize(640, 440))
  await win.dispose()
  // Windows 150%에서 최소 창의 콘텐츠 높이는 픽셀 반올림으로 441이 될 수 있다.
  const size = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    scale: devicePixelRatio,
  }))
  expect(size).toMatchObject({ width: 640, scale: 1.5 })
  expect([440, 441]).toContain(size.height)
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await button(page, "Agents").click()
  const project = join(workspace, ".omp", "agents")
  const user = join(agent, "agents")
  const name = "technical-" + "document-reviewer-".repeat(5) + "local"
  const description =
    "Review the documentation for " + "internationalization-".repeat(7) + "edge-cases."
  const valid = [
    "---",
    "name: " + name,
    "description: " + description,
    "---",
    "Do not display this section.",
  ].join("\n")
  await mkdir(project, { recursive: true })
  await mkdir(user, { recursive: true })
  const entry = join(project, "first.md")
  await writeFile(entry, valid)
  await writeFile(join(project, "second.md"), valid)
  await writeFile(join(user, "broken.md"), "---\nname: test\n---\nDo not display this section.")
  await expect(settings.getByRole("listitem")).toHaveCount(0)
  const check = settings.getByRole("button", { name: "Check agent definitions", exact: true })
  await check.focus()
  await check.press("Enter")
  const refresh = settings.getByRole("button", { name: "Refresh", exact: true })
  await expect(refresh).toBeFocused()
  await expect(settings.getByText(name, { exact: true })).toHaveCount(2)
  await expect(settings.getByText(description, { exact: true })).toHaveCount(2)
  await expect(settings.getByText(/More than one definition/)).toHaveCount(2)
  const views = settings.getByRole("button", { name: /^View text/ })
  await expect(views).toHaveCount(0)
  await expect(settings).not.toContainText(/Do not display|broken\.md|first\.md/)
  await settings.screenshot({ path: info.outputPath("agents-long.png") })
  const content = settings.getByRole("region", { name: "Settings content" })
  expect(await content.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  const invalid = settings.getByText(/Invalid definition/)
  await invalid.scrollIntoViewIfNeeded()
  await expect(invalid).toBeInViewport({ ratio: 1 })
  await expect(settings.getByRole("button", { name: "Close", exact: true })).toBeInViewport({
    ratio: 1,
  })
  await settings.screenshot({ path: info.outputPath("agents-duplicate.png") })
  await writeFile(entry + ":ignored", "blocked")
  await refresh.click()
  const retry = settings.getByRole("button", { name: "Retry", exact: true })
  await expect(retry).toBeFocused()
  await expect(settings.getByRole("alert")).toContainText("unsupported")
  await expect(settings.getByRole("listitem")).toHaveCount(0)
  await settings.screenshot({ path: info.outputPath("agents-error.png") })
  await rm(entry + ":ignored")
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await retry.press("Enter")
  await expect(refresh).toBeFocused()
  await expect(settings.getByText(name, { exact: true })).toHaveCount(2)
  await settings.screenshot({ path: info.outputPath("agents-contrast.png") })
  expect(await readFile(entry, "utf8")).toBe(valid)
  await page.emulateMedia({ forcedColors: "none", reducedMotion: "reduce" })
  await rm(join(project, "second.md"))
  await refresh.press("Enter")
  await expect(settings).toContainText("Could not determine precedence")
  await expect(views).toHaveCount(0)
  await writeFile(join(user, "broken.md"), "---\nunknown: option\n---\nUnsupported body.")
  await refresh.press("Enter")
  await expect(settings).toContainText("Unsupported definition format.")
  await expect(views).toHaveCount(0)
  await expect(settings).not.toContainText("Unsupported body.")
  await rm(join(user, "broken.md"))
  const longText = "Check the source:\n" + "LongDefinitionText".repeat(90)
  const longSource = valid.replace("Do not display this section.", longText)
  await writeFile(entry, longSource)
  await refresh.press("Enter")
  const view = button(page, `View text · Project · ${name}`)
  await expect(view).toBeEnabled()
  await page.keyboard.press("Tab")
  await expect(view).toBeFocused()
  await expect(settings).not.toContainText("LongDefinitionText")
  await settings.screenshot({ path: info.outputPath("agents-view.png") })
  await page.keyboard.press("Enter")
  const consent = await prompt(app, "View definition text?")
  const notice = consent.getByRole("alertdialog")
  await expect(notice).toContainText("sensitive")
  await expect(notice).toContainText(name)
  await expect(notice).not.toContainText(/first\.md|LongDefinitionText|[a-f0-9]{64}/i)
  await consent.bringToFront()
  await expect.poll(() => consent.evaluate(() => document.hasFocus())).toBe(true)
  await expect(button(consent, "Cancel")).toBeFocused()
  await expect(button(consent, "View text")).toBeEnabled()
  await consent.screenshot({ path: info.outputPath("agents-consent.png") })
  await consent.keyboard.press("Tab")
  await expect(button(consent, "View text")).toBeFocused()
  const closed = consent.waitForEvent("close")
  await Promise.race([consent.keyboard.press("Enter"), closed])
  await closed
  const text = settings.getByRole("region", { name: `Text · Project · ${name}` })
  await expect(text).toHaveText(longText)
  const hide = button(page, `Hide text · Project · ${name}`)
  await expect(hide).toBeFocused()
  await expect(text).toBeInViewport({ ratio: 1 })
  await expect(hide).toBeInViewport({ ratio: 1 })
  await page.keyboard.press("Tab")
  await expect(text).toBeFocused()
  await expect(text).toBeInViewport({ ratio: 1 })
  expect(await text.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await settings.screenshot({ path: info.outputPath("agents-open.png") })
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await expect(text).toBeFocused()
  await settings.screenshot({ path: info.outputPath("agents-open-contrast.png") })
  await page.keyboard.press("End")
  await expect.poll(() => text.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await page.keyboard.press("Shift+Tab")
  await expect(hide).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(view).toBeFocused()
  await expect(settings).not.toContainText("LongDefinitionText")
  await page.keyboard.press("Escape")
  await expect(settings).not.toBeVisible()
  expect(await readFile(entry, "utf8")).toBe(longSource)
})

for (const ko of [true, false]) {
  test(`R06-AC5 ${ko ? "한국어 일반" : "영어 최소"} 창에서 제안한 차이만 확인하고 원본과 취소한 입력을 보존한다`, async ({
    launch,
    workspace,
    agent,
    ompEnv,
  }, info) => {
    test.setTimeout(120000)
    const root = join(workspace, ".omp", "agents")
    const elsewhere = join(agent, "agents")
    for (const dir of [root, elsewhere]) await mkdir(dir, { recursive: true })
    const file = join(root, "project-note.md")
    const original =
      "\ufeff---\r\nname: editor\r\ndescription: original # private-comment\r\ntools: []\r\nmodel: local/private\r\n---\r\nfirst\r\nsecond\r\nlast\r\n"
    await writeFile(file, original)
    const app = await launch("ko", { ...ompEnv, NODE_USE_ENV_PROXY: "1" }, ko ? 1 : 1.5)
    const page = await connect(app, workspace)
    await button(page, "설정").click()
    await page.getByRole("combobox", { name: "테마" }).selectOption(ko ? "light" : "dark")
    if (!ko) await page.getByRole("combobox", { name: "언어" }).selectOption("en")
    const win = await app.browserWindow(page)
    await win.evaluate((w, small) => w.setSize(small ? 640 : 1440, small ? 440 : 900), !ko)
    await win.dispose()
    await button(page, ko ? "에이전트" : "Agents").click()
    await button(page, ko ? "에이전트 정의 확인" : "Check agent definitions").click()
    await button(
      page,
      ko ? "본문 보기 · 프로젝트 · editor" : "View text · Project · editor",
    ).click()
    await answer(
      await prompt(app, ko ? "정의 본문을 열까요?" : "View definition text?"),
      ko ? "본문 보기" : "View text",
    )
    const edit = button(page, ko ? "수정안 작성" : "Draft changes")
    await expect(edit).toBeVisible()
    await page.screenshot({ path: info.outputPath("original-only.png") })
    const impact = button(page, ko ? "삭제 시 영향 확인" : "Preview removal")
    const impactTitle = ko ? "삭제 시 영향을 확인할까요?" : "Preview removal?"
    const preview = ko ? "영향 확인" : "Preview impact"
    const none = page.getByText(
      ko ? /두 폴더에 같은 이름의 정의가 남지 않습니다/ : /Neither checked folder would have/,
    )
    await impact.press("Enter")
    const notice = await prompt(app, impactTitle)
    await expect(notice.getByRole("alertdialog")).toContainText("editor")
    await expect(notice.getByRole("alertdialog")).not.toContainText(/private|second|project-note/)
    await notice.screenshot({ path: info.outputPath("impact-consent.png") })
    await answer(notice, preview, false)
    await expect(edit).toBeEnabled()
    await expect(none).toHaveCount(0)
    await impact.press("Enter")
    await answer(await prompt(app, impactTitle), preview)
    await expect(none).toBeInViewport({ ratio: 1 })
    await expect(none).toContainText(ko ? "삭제하지 않았습니다" : "saved or deleted")
    expect(await readFile(file, "utf8")).toBe(original)
    await page.screenshot({ path: info.outputPath("impact-alone.png") })
    await edit.press("Enter")
    await expect(none).toHaveCount(0)
    const proposal = page.getByRole("dialog", {
      name: ko ? "수정안 작성" : "Draft changes",
      exact: true,
    })
    const description = proposal.getByRole("textbox", { name: ko ? "설명" : "Description" })
    const body = proposal.getByRole("textbox", { name: ko ? "본문" : "Text", exact: true })
    const compare = button(page, ko ? "변경 내용 비교" : "Compare changes")
    const name = ko ? "변경 전후를 비교할까요?" : "Compare your changes?"
    const action = ko ? "비교" : "Compare"
    const accepted = await page.evaluate(async () => {
      const api = window.desktop.runtime.compareAgentDefinition
      const id = crypto.randomUUID()
      const bad = [
        { id: "not-a-uuid", body: "example" },
        { id },
        { id, description: "a", name: "not-allowed" },
        { id, body: "a", path: "not-allowed" },
        { id, body: "x".repeat(1048577) },
        ...["\ud800", "a\nb", "x\u2028y", "\u200b", "\u202e", "  "].map((description) => ({
          id,
          description,
        })),
        ...["\r", "a\u0000", "\ufeff", "\udc00"].map((body) => ({ id, body })),
      ]
      for (const input of bad) {
        try {
          await api(input)
          return true
        } catch (e) {
          if (!String(e).includes("invalid")) return true
        }
      }
      return false
    })
    expect(accepted).toBe(false)
    expect(app.windows()).toHaveLength(1)
    await expect(body).toHaveValue("first\nsecond\nlast\n")
    await expect(compare).toBeDisabled()
    await description.fill("not\u2028a line")
    await expect(compare).toBeDisabled()
    await expect(proposal.getByRole("alert")).toBeVisible()
    await description.fill(ko ? "검토한 설명" : "Reviewed description")
    await body.fill("first\nchanged line\nlast\n")
    await expect(compare).toBeEnabled()
    await page.screenshot({ path: info.outputPath("change-form.png") })
    await compare.click()
    const confirm = await prompt(app, name)
    await expect(confirm.getByRole("alertdialog")).not.toContainText(
      /private|changed line|project-note/,
    )
    await expect(confirm.getByRole("alertdialog")).toContainText(ko ? "저장" : "saved")
    await confirm.screenshot({ path: info.outputPath("change-check.png") })
    await answer(confirm, action, false)
    await expect(compare).toBeEnabled()
    await expect(body).toHaveValue("first\nchanged line\nlast\n")
    await compare.click()
    await answer(await prompt(app, name), action)
    const delta = proposal.getByRole("region", { name: ko ? "변경 내용" : "Changes" })
    await expect(delta).toContainText("second")
    await expect(delta).toContainText("changed line")
    await expect(delta).toContainText(ko ? "8행" : "Line 8")
    await expect(delta).not.toContainText(/first|last|private|tools:|project-note/)
    await expect(
      proposal.getByText(ko ? "저장되지 않음" : "Not saved", { exact: true }),
    ).toBeVisible()
    await expect(compare).toBeInViewport({ ratio: 1 })
    expect(await proposal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: info.outputPath("approved-diff.png") })
    await body.fill("new proposal")
    await expect(delta).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(button(page, ko ? "계속 작성" : "Keep editing")).toBeFocused()
    await page.screenshot({ path: info.outputPath("discard-check.png") })
    await page.keyboard.press("Enter")
    await expect(body).toHaveValue("new proposal")
    await page.keyboard.press("Escape")
    const keep = button(page, ko ? "계속 작성" : "Keep editing")
    await expect(keep).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(keep).toHaveCount(0)
    await expect(proposal).toBeVisible()
    await expect(body).toBeEditable()
    await expect(body).toHaveValue("new proposal")
    await page.screenshot({ path: info.outputPath("keep-on-escape.png") })
    await compare.click()
    const stale = await prompt(app, name)
    await writeFile(join(elsewhere, "other.md"), original.replace("editor", "peer"))
    await answer(stale, action)
    await expect(proposal.getByRole("alert")).toContainText(ko ? "바뀌" : "changed")
    await expect(compare).toBeDisabled()
    await expect(body).toHaveValue("new proposal")
    await expect(body).not.toBeEditable()
    await page.screenshot({ path: info.outputPath("stale-proposal.png") })
    await proposal.getByRole("button", { name: ko ? "닫기" : "Close", exact: true }).click()
    await button(page, ko ? "수정안 버리기" : "Discard changes").click()
    await expect(proposal).toHaveCount(0)
    await expect(page.getByRole("listitem").filter({ hasText: "editor" })).toHaveCount(0)
    await expect(button(page, ko ? "다시 시도" : "Retry")).toBeFocused()
    expect(await readFile(file, "utf8")).toBe(original)
    const peerFile = join(elsewhere, "editor.md")
    const peer = original
      .replace("original # private-comment", "other")
      .replace("second", "private-user-body")
    await writeFile(peerFile, peer)
    await button(page, ko ? "다시 시도" : "Retry").click()
    await button(
      page,
      ko ? "본문 보기 · 프로젝트 · editor" : "View text · Project · editor",
    ).click()
    await answer(
      await prompt(app, ko ? "정의 본문을 열까요?" : "View definition text?"),
      ko ? "본문 보기" : "View text",
    )
    await impact.press("Enter")
    await answer(await prompt(app, impactTitle), preview)
    const remains = page.getByText(
      ko
        ? /사용자 폴더에 같은 이름의 정의가 남습니다/
        : /A user definition with this name would remain/,
    )
    await expect(remains).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole("dialog")).not.toContainText(/private|project-note|editor\.md/)
    await page.screenshot({ path: info.outputPath("impact-remains.png") })
    expect(await readFile(peerFile, "utf8")).toBe(peer)
    await impact.press("Enter")
    const waiting = await prompt(app, impactTitle)
    const external = peer.replace("other", "external")
    await writeFile(peerFile, external)
    await answer(waiting, preview)
    await expect(button(page, ko ? "다시 시도" : "Retry")).toBeFocused()
    await expect(remains).toHaveCount(0)
    await expect(impact).toHaveCount(0)
    await expect(page.getByRole("alert")).toContainText(ko ? "바뀌" : "changed")
    await page.screenshot({ path: info.outputPath("impact-conflict.png") })
    expect(await readFile(peerFile, "utf8")).toBe(external)
    expect(await readFile(file, "utf8")).toBe(original)
  })
}
