import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { readdir, readFile, rename } from "node:fs/promises"
import { join } from "node:path"
import type { ElectronApplication } from "playwright"
import { Rpc } from "../../src/main/omp/rpc"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, expectedRuntime, test } from "./environment"

test("R03-AC4·5 연결 직후 이름 변경과 이력 갱신 중 다른 세션 선택을 사용자 작업 충돌로 처리하지 않는다", async ({
  launch,
  workspace,
  ompEnv,
}) => {
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const result = await page.evaluate(async () => {
    const { chat, session, project } = window.desktop
    const projects = await project.list()
    const target = projects.ok && projects.data.projects[0]
    if (!target) throw Error("No project")
    const { projectId, workspaceId } = target
    const where = { projectId, workspaceId }
    const first = await session.create(where)
    if (!first.ok) throw Error(first.error.code)
    const key = { ...where, sessionId: first.data.session.sessionId }
    const bound = { ...key, generation: first.data.generation }
    const [view, rename] = await Promise.all([
      chat.view(bound),
      session.edit({
        ...key,
        revision: first.data.session.revision,
        action: "rename",
        title: "첫 번째",
      }),
    ])
    const saved = await session.draft({ ...key, revision: 0, body: "열어 둔 초안" })
    const second = await session.create(where)
    if (!second.ok) throw Error(second.error.code)
    const current = {
      ...where,
      sessionId: second.data.session.sessionId,
      generation: second.data.generation,
    }
    const [history, opened, competing] = await Promise.all([
      session.history(current),
      session.open(key),
      session.edit({
        ...where,
        sessionId: current.sessionId,
        revision: second.data.session.revision,
        action: "rename",
        title: "겹친 요청",
      }),
    ])
    const selected = await project.list()
    await project.select({ projectId })
    return {
      saved,
      view: view.ok,
      rename,
      history: history.ok,
      opened,
      competing,
      same: selected.ok && selected.data.selectedSessionId === key.sessionId,
    }
  })
  expect(result).toMatchObject({
    saved: { ok: true },
    view: true,
    rename: { ok: true, data: { session: { title: "첫 번째" } } },
    history: true,
    opened: { ok: true, data: { draft: { body: "열어 둔 초안" }, session: { title: "첫 번째" } } },
    same: true,
  })
  expect(result.competing).toMatchObject({ ok: false, error: { code: "busy" } })
})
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
  const owner = await app.browserWindow(page)
  const client = await page.context().newCDPSession(page)
  try {
    // Playwright는 기본값으로 최소화한 창까지 포커스 상태로 에뮬레이션한다.
    await client.send("Emulation.setFocusEmulationEnabled", { enabled: false })
    await owner.evaluate((win) => win.minimize())
    await expect.poll(() => owner.evaluate((win) => win.isMinimized())).toBe(true)
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false)
    await owner.evaluate((win) => {
      win.restore()
      win.focus()
    })
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
    await expect(name).toHaveValue("한글 작업")
  } finally {
    await client.detach()
    await owner.dispose()
  }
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
  const sessionId = await page.evaluate(async () => {
    const reply = await window.desktop.session.list({ folder: "deleted", query: "한글 작업" })
    if (!reply.ok || !reply.data[0]) throw Error("Missing entry in Trash")
    return reply.data[0].sessionId
  })
  async function purge(accept: boolean) {
    await choose("한글 작업", "영구 삭제")
    const panel = await prompt(app, "휴지통에서 이 항목을 영구 삭제할까요?")
    await expect(panel.locator("dl dt")).toHaveText(["세션 이름", "작업 경로", "세션 ID"])
    expect(await field(panel, "세션 이름").textContent()).toBe("한글 작업")
    expect(await field(panel, "작업 경로").textContent()).toBe(workspace)
    expect(await field(panel, "세션 ID").textContent()).toBe(sessionId)
    await expect(panel.locator("main p")).toHaveText(
      "Desktop 색인에서만 제거하며 되돌릴 수 없습니다. OMP 원본과 프로젝트 파일, Worktree, 체크포인트는 유지합니다.",
    )
    await answer(panel, "영구 삭제", accept)
  }
  await purge(false)
  await expect(nav()).toContainText("한글 작업")
  await purge(true)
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
  if (!pathDir || !ompEnv.OMP_DAEMON_DIR) throw Error("Missing isolated installation")
  const exe = join(pathDir, "omp.exe")
  // OMP는 데몬이 없으면 자기 프로세스의 점유만 보고한다. 두 실행본보다 먼저 전용 데몬을 연다.
  const isolated = { ...env, ...ompEnv, OMP_DAEMON_IDLE_GRACE_MS: "180000" }
  const daemon = spawn(exe, ["__omp_worker_daemon"], {
    cwd: workspace,
    env: isolated,
    stdio: "ignore",
    windowsHide: true,
  })
  const closed = once(daemon, "close")
  const database = join(ompEnv.OMP_DAEMON_DIR, "daemon.db")
  try {
    await once(daemon, "spawn")
    await expect.poll(() => existsSync(database)).toBe(true)
    await verifyOccupiedSession(app, workspace, agent, exe, isolated)
    await app.close()
  } finally {
    daemon.kill()
    await closed
  }
})

async function verifyOccupiedSession(
  app: ElectronApplication,
  workspace: string,
  agent: string,
  exe: string,
  env: NodeJS.ProcessEnv,
) {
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
  const tooLong = "한".repeat(150)
  await renameFirst(tooLong)
  await expect(page.getByRole("alert")).toContainText("짧게")
  const editor = nav.getByRole("textbox", { name: "세션 이름" })
  await expect(editor).toHaveValue(tooLong)
  await expect(editor).toBeFocused()
  await expect(editor).toHaveAccessibleDescription(/짧게/)
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("새 세션")
  await button(page, "새 작업").click()
  await expect(editor).not.toBeVisible()
  await expect(page.getByRole("alert")).not.toBeVisible()
  await button(page, "Local 세션 시작").click()
  await expect(main).toContainText("vllm/alpha")
  const second = (await list())[0]
  if (!second) throw Error("No second session")
  expect(second.sessionId).not.toBe(first.sessionId)
  await renameFirst("두 번째")
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("두 번째")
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
  const ids: string[] = []
  let path = ""
  for (const file of originals) {
    const candidate = join(agent, "sessions", file)
    const id = file.match(/([0-9a-f-]{36})\.jsonl$/)?.[1]
    if (!id) throw Error("Missing OMP session ID")
    ids.push(id)
    if (!(await readFile(candidate, "utf8")).includes("두 번째")) path = candidate
  }
  expect(path).not.toBe("")
  const other = await Rpc.start(exe, workspace, "always-ask", () => {}, {
    env,
    args: ["--session-id", randomUUID(), "--offline", "--no-tools", "--no-extensions"],
  })
  try {
    expect(await other.request("switch_session", { sessionPath: path })).toMatchObject({
      cancelled: false,
    })
    // switch_session은 별도 원본으로 우회한 경우에도 취소되지 않는다.
    expect(await other.request("get_state")).toMatchObject({ sessionFile: path })
    await expect
      .poll(() => other.request("get_session_lease", { sessionIds: ids }))
      .toEqual({
        held: expect.arrayContaining(ids),
        unknown: [],
      })
    await nav.getByRole("button", { name: "새 세션", exact: true }).click()
    await expect(page.getByRole("alert")).toContainText("점유")
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("두 번째")
  } finally {
    await other.close()
  }
  const before = await readFile(path)
  await rename(path, `${path}.moved`)
  await nav.getByRole("button", { name: "새 세션", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("찾을 수 없")
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("두 번째")
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await readFile(`${path}.moved`)).toEqual(before)
  await rename(`${path}.moved`, path)
  await nav.getByRole("button", { name: "새 세션", exact: true }).click()
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("새 세션")
  await expect.poll(async () => (await list())[0]?.sessionId).toBe(first.sessionId)
  await nav.getByRole("button", { name: "두 번째", exact: true }).click()
  await expect(main.getByRole("textbox", { name: "메시지", exact: true })).toHaveValue(
    "보존할 입력",
  )
  const restored = await page.evaluate(async ({ projectId, workspaceId, sessionId }) => {
    return await window.desktop.session.open({ projectId, workspaceId, sessionId })
  }, second)
  expect(restored.ok && restored.data.draft).toEqual({ body: "보존할 입력", revision: 1 })
}
