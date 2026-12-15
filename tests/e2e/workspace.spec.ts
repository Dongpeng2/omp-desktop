import { expect, test } from "./desktop"

test("R01-AC5 명령 팔레트 취소는 실행 없이 이전 위치로 돌아간다", async ({ launch }) => {
  const page = await (await launch()).firstWindow()
  const search = page.getByRole("button", { name: "검색", exact: true })
  await search.focus({ timeout: 3000 })
  await page.keyboard.press("Control+k")
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" })
  await expect(dialog.getByRole("searchbox")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(dialog).not.toBeVisible()
  await expect(search).toBeFocused()
})

test("R01-AC5 좁은 창에서 마지막 명령까지 이동하면 선택과 검색이 함께 보인다", async ({
  launch,
}) => {
  const app = await launch()
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  await page.getByRole("button", { name: "검색", exact: true }).click()
  const dialog = page.getByRole("dialog")
  const search = dialog.getByRole("searchbox")
  await search.press("ArrowUp")
  const last = dialog.getByRole("button", { name: "진단 센터" })
  await expect(last).toHaveAttribute("aria-current", "true")
  await expect(last).toBeInViewport({ ratio: 1, timeout: 2000 })
  await expect(search).toBeInViewport({ ratio: 1 })
  await search.press("Enter")
  await expect(page.getByRole("textbox", { name: "보고서 미리보기" })).toBeVisible()
})

test("R01-AC1 빈 프로젝트의 초기 배치와 각 도구 패널을 열고 닫는다", async ({ launch }, info) => {
  const page = await (await launch()).firstWindow()
  await expect(page.getByRole("navigation", { name: "프로젝트" })).toBeVisible()
  await expect(page.getByRole("main")).toContainText("폴더")
  await expect(page.getByRole("contentinfo")).toContainText("OMP")
  await expect(page.getByRole("tablist")).toBeHidden()
  await expect(page.getByRole("region", { name: "터미널" })).toBeHidden()
  const mark = page
    .getByRole("banner")
    .getByText("OMP Desktop", { exact: true })
    .locator('[aria-hidden="true"]')
  await expect(mark).toBeInViewport({ ratio: 1 })
  await expect(mark).toHaveCSS("height", "22px")
  await expect(mark).toHaveCSS("width", "22px")
  await page.emulateMedia({ forcedColors: "active" })
  await expect(mark).toHaveCSS("background-image", /url\(/)
  await page.emulateMedia({ forcedColors: "none" })
  await page.screenshot({ path: info.outputPath("start.png") })
  await page.keyboard.press("Control+k")
  await page.getByRole("searchbox").fill("오른쪽 패널")
  await page.keyboard.press("Enter")
  for (const name of ["변경 사항", "파일", "에이전트"]) {
    const tab = page.getByRole("tab", { name })
    await tab.click()
    await expect(tab).toHaveAttribute("aria-selected", "true")
    await expect(page.getByRole("tabpanel", { name })).toBeVisible()
    await expect(page.getByRole("tabpanel", { name })).toContainText("폴더를 열어")
  }
  await page.keyboard.press("Control+Backquote")
  await expect(page.getByRole("region", { name: "터미널" })).toBeVisible()
  await expect(page.getByRole("region", { name: "터미널" })).toContainText("폴더를 열어")
  await page.screenshot({ path: info.outputPath("panels.png") })
  await page.keyboard.press("Control+Backquote")
  await page.keyboard.press("Control+Shift+b")
  await expect(page.getByRole("region", { name: "터미널" })).toBeHidden()
  await expect(page.getByRole("tablist")).toBeHidden()
})

test("R01-AC1·R05-AC6 오른쪽 TODO를 키보드로 열고 작은 창에서도 네 탭과 닫기를 유지한다", async ({
  launch,
}, info) => {
  const app = await launch("en", {}, 1)
  const page = await app.firstWindow()
  await expect(page.getByRole("navigation", { name: "Projects" })).toBeVisible()
  await page.keyboard.press("Control+Shift+b")
  const changes = page.getByRole("tab", { name: "Changes" })
  const todo = page.getByRole("tab", { name: "TODO" })
  await changes.press("ArrowLeft")
  await expect(todo).toBeFocused()
  await expect(todo).toHaveAttribute("aria-selected", "true")
  const panel = page.getByRole("tabpanel", { name: "TODO" })
  await expect(panel).toContainText("Open a project folder")
  await todo.press("ArrowRight")
  await expect(changes).toBeFocused()
  await page.getByRole("tab", { name: "Agents" }).press("ArrowRight")
  await expect(todo).toBeFocused()
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(640, 440),
  )
  await expect
    .poll(() => page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]))
    .toEqual([640, 440, 1])
  const right = page.getByRole("separator", { name: "Right panel width" })
  await right.press("End")
  await right.press("Home")
  await expect(right).toHaveAttribute("aria-valuenow", "300")
  const tabs = page.getByRole("tablist")
  await expect(tabs.getByRole("tab")).toHaveText(["Changes", "Files", "Agents", "TODO"])
  for (const tab of await tabs.getByRole("tab").all()) {
    await expect(tab).toBeInViewport({ ratio: 1 })
    expect(await tab.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  }
  await todo.focus()
  await page.screenshot({ path: info.outputPath("todo-empty-en.png") })
  await page.keyboard.press("Tab")
  const close = page.getByRole("button", { name: "Close", exact: true })
  await expect(close).toBeFocused()
  await expect(close).toBeInViewport({ ratio: 1 })
  await page.keyboard.press("Enter")
  await expect(tabs).toBeHidden()
  await page.keyboard.press("Control+Shift+b")
  await expect(todo).toHaveAttribute("aria-selected", "true")
  const restored = await (await launch("en", {}, 1.5)).firstWindow()
  await expect(restored.getByRole("tab", { name: "TODO" })).toHaveAttribute("aria-selected", "true")
  await expect(restored.getByRole("tabpanel", { name: "TODO" })).toContainText(
    "Open a project folder",
  )
})
test("R01-AC2 좌우 너비와 접힘을 재실행해도 유지하고 좁은 창에서 다시 연다", async ({
  launch,
}, info) => {
  const page = await (await launch()).firstWindow()
  const left = page.getByRole("separator", { name: "왼쪽 패널 너비" })
  await left.press("ArrowRight")
  await expect(left).toHaveAttribute("aria-valuenow", "280")
  await page.keyboard.press("Control+b")
  await expect(left).toBeHidden()
  await page.keyboard.press("Control+Shift+b")
  const right = page.getByRole("separator", { name: "오른쪽 패널 너비" })
  const box = await right.boundingBox()
  if (!box) throw new Error("오른쪽 패널 경계를 찾을 수 없습니다.")
  await page.mouse.move(box.x + 4, box.y + 24)
  await page.mouse.down()
  await page.mouse.move(box.x - 36, box.y + 24)
  await page.mouse.up()
  await expect(right).toHaveAttribute("aria-valuenow", "486")

  const next = await launch()
  const reopened = await next.firstWindow()
  await expect(reopened.getByRole("tablist")).toBeVisible()
  await expect(reopened.getByRole("navigation")).toBeHidden()
  await expect(reopened.getByRole("separator", { name: "오른쪽 패널 너비" })).toHaveAttribute(
    "aria-valuenow",
    "486",
  )
  await reopened.keyboard.press("Control+b")
  await expect(reopened.getByRole("separator", { name: "왼쪽 패널 너비" })).toHaveAttribute(
    "aria-valuenow",
    "280",
  )
  await next.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  await expect(reopened.getByRole("button", { name: "왼쪽 패널" })).toBeInViewport()
  await expect(reopened.getByRole("button", { name: "오른쪽 패널" })).toBeInViewport()
  await expect(reopened.getByRole("main")).toBeInViewport({ ratio: 0.95 })
  await expect(reopened.getByRole("tab", { name: "에이전트" })).toBeInViewport({ ratio: 1 })
  await reopened.screenshot({ path: info.outputPath("compact.png") })
  await reopened.getByRole("button", { name: "오른쪽 패널" }).click()
  await reopened.getByRole("button", { name: "왼쪽 패널" }).click()
  await expect(reopened.getByRole("main")).toBeInViewport({ ratio: 0.95 })
})
