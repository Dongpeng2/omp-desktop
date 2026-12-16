import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rename } from "node:fs/promises"
import { join } from "node:path"
import type { ElectronApplication } from "playwright"
import { Rpc } from "../../src/main/omp/rpc"
import { answer, field, prompt } from "../e2e/consent"
import { button, chooseFolder, connect, create } from "./actions"
import { expect, expectedRuntime, expectedVersion, test } from "./environment"

test("R01-AC5 Ctrl+K로 프로젝트·Local 세션을 오가고 패널 조작과 취소 후 초안을 유지한다", async ({
  launch,
  home,
  ompEnv,
}, info) => {
  test.setTimeout(180_000)
  const installDir = ompEnv.PATH?.split(";")[0]
  if (!installDir) throw Error("격리한 OMP 설치본이 없습니다.")
  const app = await launch("ko", ompEnv)
  const page = await app.firstWindow()
  await button(page, "OMP 준비").click()
  const setup = page.getByRole("dialog")
  await expect(setup).toContainText(`기존 설치본 · OMP ${expectedVersion}`)
  await button(page, "연결 확인").click()
  const connection = await prompt(app, "이 설치본으로 OMP에 연결할까요?")
  await expect(field(connection, "출처")).toHaveText("서명된 로컬 실행 파일")
  await expect(field(connection, "대상 버전")).toHaveText(expectedVersion)
  expect(await field(connection, "대상 경로").textContent()).toBe(join(installDir, "omp.exe"))
  await answer(connection, "연결")
  await expect(setup).toContainText("RPC-UI v2")
  await page.keyboard.press("Escape")
  await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)

  const a = { project: "가람", name: "가람 작업", draft: "강가 산책로를 정리할 초안" }
  const b = { project: "나래", name: "나래 작업", draft: "새 관찰 일지를 쓸 초안" }
  const main = page.getByRole("main")
  const heading = main.getByRole("heading", { level: 1 })
  const header = page.getByRole("banner")
  const active = page.getByRole("navigation").locator('button[aria-current="true"]')
  const input = main.getByRole("textbox", { name: "메시지", exact: true })
  const tools = "오른쪽 패널"
  const tabs = page.getByRole("tablist", { name: tools })

  async function projectHome(project: string) {
    await expect(header.getByText(project, { exact: true })).toBeVisible()
    await expect(heading).toHaveText(project)
    await expect(active).toHaveText([project])
    await expect(main.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
    await expect(input).toHaveCount(0)
  }
  async function session({ project, name, draft }: typeof a, expanded = false) {
    await expect(header.getByText(project, { exact: true })).toBeVisible()
    await expect(heading).toHaveText(name)
    await expect(active).toHaveText([project, name])
    await expect(input).toHaveValue(draft)
    await expect(button(page, tools)).toHaveAttribute("aria-pressed", String(expanded))
    await expect(tabs).toBeVisible({ visible: expanded })
    await expect(main.getByText("저장된 대화가 없습니다.", { exact: true })).toBeVisible()
    await expect(main.getByRole("article", { name: "나", exact: true })).toHaveCount(0)
  }
  async function prepare(item: typeof a, action: string) {
    // 시험용 HOME은 home/profile이다. 두 프로젝트는 그 옆에 둔다.
    const path = join(home, item.project)
    await mkdir(path)
    await chooseFolder(app, path)
    await button(page, action).click()
    const trust = await prompt(app, "이 폴더를 신뢰할까요?")
    expect(await field(trust, "프로젝트 경로").textContent()).toBe(path)
    await answer(trust, "폴더 신뢰")
    await projectHome(item.project)
    await create(page, item.name)
    await expect(heading).toHaveText(item.name)
    await expect(input).toHaveValue("")
    await input.fill(item.draft)
    await session(item)
    const title = await button(page, item.name).getAttribute("title")
    const identity = title?.match(/Local · .{8}$/)?.[0]
    if (!identity) throw Error(`${item.name}의 Local 세션 ID를 확인할 수 없습니다.`)
    return `${item.name} · ${item.project} · ${identity}`
  }

  const first = await prepare(a, "폴더 열기")
  const second = await prepare(b, "폴더 추가")
  const palette = page.getByRole("dialog", { name: "명령 팔레트" })
  const query = palette.getByRole("searchbox", { name: "명령 검색" })
  const selected = palette.locator('button[aria-current="true"]')
  async function search(text: string) {
    await expect(main.getByText("세션 확인 중…", { exact: true })).toBeHidden()
    await page.keyboard.press("Control+k")
    await expect(query).toBeFocused()
    await page.keyboard.insertText(text)
    await expect(query).toHaveValue(text)
  }
  async function target(title: string) {
    await expect(selected).toHaveAttribute("title", title)
    await expect(selected.getByText(title, { exact: true })).toBeInViewport()
    await expect(selected).toBeEnabled()
    await expect(query).toBeFocused()
  }
  async function projectTarget(item: typeof a, command: string) {
    await search(item.project)
    await target(command)
    await query.press("ArrowDown")
    await target(`${item.project} · ${join(home, item.project)}`)
  }
  async function close(key: "Enter" | "Escape") {
    await expect(query).toBeFocused()
    await query.press(key)
    await expect(palette).toBeHidden()
  }
  async function recordFocus(stage: string) {
    await info.attach(stage, {
      body: await page.evaluate(() => {
        const el = document.activeElement
        return `${el?.tagName} ${el?.getAttribute("aria-label") ?? ""}`.trim()
      }),
      contentType: "text/plain",
    })
  }

  await expect(input).toBeFocused()
  await search(b.name)
  await target(second)
  await close("Escape")
  await expect(input).toBeFocused()
  await session(b)

  const sidebar = page.getByRole("navigation")
  const filter = sidebar.getByRole("searchbox", { name: "세션 검색" })
  await filter.fill("표시되지 않는 검색어")
  await expect(sidebar.getByText("일치하는 세션이 없습니다.")).toBeVisible()
  await search(a.name)
  await target(first)
  await palette.screenshot({ path: info.outputPath("filtered-palette.png") })
  await close("Escape")
  await expect(filter).toBeFocused()
  await expect(filter).toHaveValue("표시되지 않는 검색어")
  await expect(input).toHaveValue(b.draft)

  for (const folder of ["보관함", "휴지통"]) {
    const choice = sidebar.getByRole("button", { name: folder, exact: true })
    await choice.click()
    await expect(choice).toHaveAttribute("aria-pressed", "true")
    await expect(sidebar.getByText("표시할 세션이 없습니다.")).toBeVisible()
    await search(b.name)
    await target(second)
    await palette.screenshot({ path: info.outputPath(`folder-${folder}.png`) })
    await close("Escape")
    await expect(choice).toHaveAttribute("aria-pressed", "true")
    await expect(choice).toBeFocused()
    await expect(input).toHaveValue(b.draft)
  }

  await search(a.name)
  await target(first)
  await close("Enter")
  await session(a)
  await expect(filter).toHaveValue("")
  await expect(button(page, "대화")).toHaveAttribute("aria-pressed", "true")
  await recordFocus("가람 세션 전환 후 초점")
  await page.screenshot({ path: info.outputPath("session-a.png") })

  await projectTarget(b, second)
  await page.screenshot({ path: info.outputPath("project-search.png") })
  await close("Enter")
  await projectHome(b.project)
  await recordFocus("나래 프로젝트 전환 후 초점")
  await search(b.name)
  await target(second)
  await close("Enter")
  await session(b)
  await recordFocus("나래 세션 복귀 후 초점")

  await input.click()
  for (const expanded of [true, false]) {
    await expect(input).toBeFocused()
    await search(tools)
    await target(tools)
    await close("Enter")
    await expect(input).toBeFocused()
    await session(b, expanded)
    if (expanded) await page.screenshot({ path: info.outputPath("session-b-tools.png") })
  }

  await projectTarget(a, first)
  await close("Escape")
  await expect(input).toBeFocused()
  await session(b)
  await page.screenshot({ path: info.outputPath("project-cancel.png") })

  await search("없는 프로젝트와 세션")
  const status = palette.getByRole("status")
  await expect(status).toHaveText("일치하는 명령이 없습니다.")
  await expect(selected).toHaveCount(0)
  await expect(query).toBeFocused()
  await query.press("Enter")
  await expect(status).toHaveText("일치하는 명령이 없습니다.")
  await expect(selected).toHaveCount(0)
  await close("Escape")
  await expect(input).toBeFocused()
  await session(b)

  await projectTarget(b, second)
  await close("Enter")
  await projectHome(b.project)
  await button(page, "신뢰 철회").click()
  const revoke = await prompt(app, "프로젝트 신뢰를 철회할까요?")
  expect(await field(revoke, "프로젝트 경로").textContent()).toBe(join(home, b.project))
  await expect(revoke.locator("dl dd")).toHaveCount(1)
  await answer(revoke, "철회")
  await expect(sidebar).toContainText("신뢰 필요")
  await search(a.name)
  await target(first)
  await query.fill(b.name)
  await expect(query).toHaveValue(b.name)
  await expect(status).toHaveText("일치하는 명령이 없습니다.")
  await palette.screenshot({ path: info.outputPath("revoked-session.png") })
  await expect(selected).toHaveCount(0)
  await close("Escape")
})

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
