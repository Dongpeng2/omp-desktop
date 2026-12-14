import { randomUUID } from "node:crypto"
import { readdir, readFile, rename } from "node:fs/promises"
import { join } from "node:path"
import { Rpc } from "../../src/main/omp/rpc"
import { button, connect, dialogs } from "./actions"
import { expect, expectedRuntime, test } from "./environment"

test("R03-AC1·5·6·7·9 실제 빈 원본 생성, 이름·고정, 재개·복원과 색인만 삭제", async ({
  launch,
  workspace,
  ompEnv,
  agent,
}, info) => {
  test.setTimeout(180000)
  let app = await launch("ko", ompEnv)
  let page = await connect(app, workspace)
  const nav = () => page.getByRole("navigation")
  const choose = async (title: string, action: string) => {
    await button(page, `${title} 메뉴`).click()
    await page.getByRole("menuitem", { name: action, exact: true }).click()
  }
  await expect(page.getByText(/Git 저장소가 아니|Git을 찾을 수 없/)).toBeVisible({ timeout: 4000 })
  await button(page, "Local 세션 시작").click({ timeout: 3000 })
  await expect(page.getByRole("main")).toContainText("vllm/alpha")
  await choose("새 세션", "이름 변경")
  const name = page.getByRole("textbox", { name: /이름/ })
  await name.fill("한글 작업")
  await name.press("Enter")
  await expect(nav()).toContainText("한글 작업")
  await choose("한글 작업", "고정")
  await expect(nav().getByRole("list", { name: "고정" })).toContainText("한글 작업")
  await page.keyboard.press("Control+k")
  const palette = page.getByRole("dialog")
  await palette.getByRole("searchbox").fill("한글 작업")
  await expect(palette).toContainText("한글 작업")
  await page.keyboard.press("Escape")
  await page.screenshot({ path: info.outputPath("session.png") })
  app = await launch("ko", ompEnv)
  page = await app.firstWindow()
  await dialogs(app, workspace)
  await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
  await expect(nav().getByRole("list", { name: "고정" })).toContainText("한글 작업")
  await nav().getByText("한글 작업", { exact: true }).click()
  await expect(page.getByRole("main")).toContainText("vllm/alpha")
  await choose("한글 작업", "보관")
  await expect(nav()).not.toContainText("한글 작업")
  await button(page, "보관함").click()
  await choose("한글 작업", "복원")
  await expect(page.getByRole("main")).toContainText("한글 작업")
  await choose("한글 작업", "삭제")
  await expect(nav()).not.toContainText("한글 작업")
  await button(page, "휴지통").click()
  await expect(nav()).toContainText("한글 작업")
  const files = (await readdir(agent, { recursive: true })).filter((f) => f.endsWith(".jsonl"))
  const originals = []
  for (const f of files) {
    const data = await readFile(join(agent, f), "utf8")
    if (data.includes('"type":"session"') && data.includes("한글 작업")) originals.push({ f, data })
  }
  expect(originals).toHaveLength(1)
  await dialogs(app, workspace, false)
  await choose("한글 작업", "영구 삭제")
  await expect
    .poll(() => app.evaluate(() => Reflect.get(globalThis, "confirmation")))
    .toContain("색인")
  await expect(nav()).toContainText("한글 작업")
  await dialogs(app, workspace)
  await choose("한글 작업", "영구 삭제")
  await expect(nav()).not.toContainText("한글 작업")
  for (const { f, data } of originals) expect(await readFile(join(agent, f), "utf8")).toBe(data)
})

test("R03-AC5·7 동명 원본의 점유·제목 초과·누락 시 다른 대화와 초안을 유지한다", async ({
  launch,
  agent,
  ompEnv,
  workspace,
}) => {
  test.setTimeout(180000)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const nav = page.getByRole("navigation")
  const list = () =>
    page.evaluate(async () => {
      const reply = await window.desktop.session.list({ folder: "active", query: "" })
      if (!reply.ok) throw Error(reply.error.code)
      return reply.data
    })
  const main = page.getByRole("main")
  await button(page, "Local 세션 시작").click()
  await expect(main).toContainText("vllm/alpha")
  const first = (await list())[0]
  if (!first) throw Error("No session")
  const renameFirst = async (name: string) => {
    await button(page, "새 세션 메뉴").first().click()
    await page.getByRole("menuitem", { name: "이름 변경" }).click()
    await page.getByRole("textbox", { name: "세션 이름" }).fill(name)
    await page.keyboard.press("Enter")
  }
  await renameFirst("한".repeat(150))
  await expect(page.getByRole("alert")).toContainText("짧게")
  await expect(main.getByRole("heading")).toHaveText("새 세션")
  await button(page, "새 작업").click()
  await button(page, "Local 세션 시작").click()
  await expect(main).toContainText("vllm/alpha")
  const second = (await list())[0]
  if (!second) throw Error("No second session")
  expect(second.sessionId).not.toBe(first.sessionId)
  await renameFirst("두 번째")
  await expect(main.getByRole("heading")).toHaveText("두 번째")
  await expect(button(page, "새 세션 메뉴")).toHaveCount(1)
  const current = await page.evaluate(async ({ projectId, workspaceId, sessionId }) => {
    return await window.desktop.session.draft({
      projectId,
      workspaceId,
      sessionId,
      body: "보존할 입력",
      revision: 0,
    })
  }, second)
  expect(current.ok).toBe(true)
  const originals = (await readdir(join(agent, "sessions"), { recursive: true })).filter((f) =>
    f.endsWith(".jsonl"),
  )
  expect(originals).toHaveLength(2)
  let path = ""
  for (const file of originals) {
    const candidate = join(agent, "sessions", file)
    if (!(await readFile(candidate, "utf8")).includes("두 번째")) path = candidate
  }
  expect(path).not.toBe("")
  const env = await app.evaluate(() => {
    const allowed = [
      "SystemRoot",
      "WINDIR",
      "PATH",
      "USERPROFILE",
      "HOME",
      "PI_CODING_AGENT_DIR",
      "HOMEDRIVE",
      "HOMEPATH",
      "APPDATA",
      "LOCALAPPDATA",
      "TEMP",
      "TMP",
      "TMPDIR",
      "NODE_ENV",
      "BUN_ENV",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
    ]
    return Object.fromEntries(allowed.map((k) => [k, process.env[k]]))
  })
  const pathDir = ompEnv.PATH?.split(";")[0]
  if (!pathDir) throw Error("No signed OMP")
  const other = await Rpc.start(join(pathDir, "omp.exe"), workspace, "always-ask", () => {}, {
    env: { ...env, ...ompEnv },
    args: ["--session-id", randomUUID(), "--offline", "--no-tools", "--no-extensions"],
  })
  try {
    expect(await other.request("switch_session", { sessionPath: path })).toMatchObject({
      cancelled: false,
    })
    await nav.getByRole("button", { name: "새 세션", exact: true }).click()
    await expect(page.getByRole("alert")).toContainText("점유")
    await expect(main.getByRole("heading")).toHaveText("두 번째")
  } finally {
    await other.close()
  }
  const before = await readFile(path)
  await rename(path, `${path}.moved`)
  await nav.getByRole("button", { name: "새 세션", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("찾을 수 없")
  await expect(main.getByRole("heading")).toHaveText("두 번째")
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await readFile(`${path}.moved`)).toEqual(before)
  await rename(`${path}.moved`, path)
  await nav.getByRole("button", { name: "새 세션", exact: true }).click()
  await expect(main.getByRole("heading")).toHaveText("새 세션")
  await expect.poll(async () => (await list())[0]?.sessionId).toBe(first.sessionId)
  const restored = await page.evaluate(async ({ projectId, workspaceId, sessionId }) => {
    return await window.desktop.session.open({ projectId, workspaceId, sessionId })
  }, second)
  expect(restored.ok && restored.data.draft).toEqual({ body: "보존할 입력", revision: 1 })
})
