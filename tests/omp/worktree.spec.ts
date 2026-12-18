import { execFileSync } from "node:child_process"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect, create } from "./actions"
import { expect, test } from "./chat-fixture"
import { expectedRuntime } from "./environment"

async function repository(home: string, workspace: string) {
  await mkdir(workspace)
  const system = process.env.SystemRoot ?? "C:\\Windows"
  const gitPath = execFileSync(join(system, "System32", "where.exe"), ["git.exe"], {
    encoding: "utf8",
  }).split(/\r?\n/)[0]
  if (!gitPath) throw Error("Git for Windows is required")
  const git = (...args: string[]) =>
    execFileSync(gitPath, args, {
      cwd: workspace,
      encoding: "utf8",
      env: {
        SystemRoot: system,
        HOME: home,
        USERPROFILE: home,
        PATH: join(system, "System32"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "NUL",
        GIT_TERMINAL_PROMPT: "0",
      },
    }).trim()
  git("init", "--initial-branch=main")
  const file = join(workspace, "hello.txt")
  await writeFile(file, "initial")
  git("add", "hello.txt")
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "initial")
  return { git, file }
}

test("R03-AC2 Git 체크아웃 후 중단한 Worktree를 재시작 뒤 확인하고 원래 작업 폴더와 분리한다", async ({
  home,
  project,
  launch,
  ompEnv,
}, info) => {
  test.setTimeout(180000)
  const workspace = join(project, "main")
  const { git, file } = await repository(home, workspace)
  await writeFile(file, "staged")
  git("add", "hello.txt")
  await writeFile(file, "local")
  const oid = git("rev-parse", "HEAD")
  const env = { ...ompEnv, ProgramFiles: process.env.ProgramFiles ?? "C:\\Program Files" }
  let app = await launch("ko", env)
  let page = await connect(app, workspace)
  await expect(page.getByRole("main")).toContainText("main", { timeout: 6000 })
  const trigger = `CREATE TRIGGER interrupt BEFORE INSERT ON workspaces WHEN NEW.kind='worktree' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`
  const dbFile = join(home, "desktop.sqlite")
  function execute(sql: string) {
    using db = new DatabaseSync(dbFile)
    db.exec(sql)
  }
  async function approveWorktree(title: string, action: string) {
    const panel = await prompt(app, title)
    await expect(panel.locator("dl dt")).toHaveText([
      "원본 경로",
      "대상 경로",
      "브랜치",
      "시작 커밋",
    ])
    expect(await field(panel, "원본 경로").textContent()).toBe(workspace)
    const target = await field(panel, "대상 경로").textContent()
    expect(await field(panel, "브랜치").textContent()).toBe("topic/one")
    expect(await field(panel, "시작 커밋").textContent()).toBe(oid)
    await expect(panel.locator("main p")).toHaveText(
      "체크아웃 필터, OMP 설정과 명령이 사용자 권한으로 실행될 수 있습니다. 접근은 새 폴더에 한정되지 않습니다.",
    )
    await answer(panel, action)
    return target
  }
  // 폴더 이름도 main이다. 상태 조회가 끝나기 전에 앱 DB에 트리거를 설치하지 않는다.
  const create = button(page, "Worktree 만들기")
  await expect(create).toBeVisible()
  await expect(create).toBeEnabled()
  execute(trigger)
  await create.click()
  await page.getByRole("textbox", { name: "새 브랜치" }).fill("topic/one")
  await button(page, "만들고 시작").click()
  const created = await approveWorktree("새 Worktree를 만들고 신뢰할까요?", "신뢰하고 만들기")
  await expect(page.getByRole("main")).toContainText("미등록 Worktree")
  expect(git("worktree", "list", "--porcelain")).toContain("refs/heads/topic/one")
  await expect(button(page, "새 세션 메뉴")).toHaveCount(0)
  execute("DROP TRIGGER interrupt")
  app = await launch("ko", env)
  page = await app.firstWindow()
  await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
  await expect(page.getByRole("main")).toContainText("topic/one")
  await button(page, "확인하고 연결").click()
  const reconnected = await approveWorktree(
    "남아 있는 Worktree를 확인하고 연결할까요?",
    "신뢰하고 연결",
  )
  await expect(page.getByRole("main")).toContainText("vllm/alpha")
  await expect(page.getByRole("main")).toContainText("Worktree")
  const rows = git("worktree", "list", "--porcelain")
    .split(/\r?\n/)
    .filter((row) => row.startsWith("worktree "))
  expect(rows).toHaveLength(2)
  const dir = rows[1]?.slice(9).replaceAll("/", "\\") ?? ""
  expect(created).toBe(dir)
  expect(reconnected).toBe(dir)
  await expect(page.getByRole("main")).toContainText(dir)
  expect(await readFile(join(dir, "hello.txt"), "utf8")).toBe("initial")
  expect(await readFile(file, "utf8")).toBe("local")
  expect(git("show", ":hello.txt")).toBe("staged")
  expect(git("branch", "--show-current")).toBe("main")
  await page.screenshot({ path: info.outputPath("worktree.png") })
  await writeFile(join(dir, "hello.txt"), "이 작업 위치에서만 바꿈")
  const side = button(page, "오른쪽 패널")
  if ((await side.getAttribute("aria-pressed")) === "false") await side.click()
  await page.getByRole("tab", { name: "변경 사항" }).click()
  const changes = page.getByRole("tabpanel", { name: "변경 사항" })
  await changes.getByRole("button", { name: "Git 변경", exact: true }).click()
  await changes.getByRole("button", { name: "미스테이징: hello.txt" }).click()
  await expect(changes).toContainText("initial")
  await expect(changes).toContainText("이 작업 위치에서만 바꿈")
  await expect(changes).not.toContainText("local")
  await expect(changes).not.toContainText("staged")
  await page.screenshot({ path: info.outputPath("changes-worktree.png") })
  expect(await readFile(file, "utf8")).toBe("local")
  expect(git("show", ":hello.txt")).toBe("staged")
})

test("R03-AC3·4 / AT03 같은 Git 폴더의 두 Local 세션에서 Worktree 권고를 취소한 뒤 새 확인으로만 전송한다", async ({
  home,
  project,
  ompEnv,
  chat,
  launch,
}, info) => {
  const source = join(project, "source")
  await repository(home, source)
  const env = { ...ompEnv, ProgramFiles: process.env.ProgramFiles ?? "C:\\Program Files" }
  const app = await launch("ko", env)
  const page = await connect(app, source)
  const main = page.getByRole("main")
  const input = main.getByRole("textbox", { name: "메시지", exact: true })
  const send = button(page, "전송")
  const history = main.getByRole("region", { name: "대화 이력" })
  const messages = history.getByRole("article").locator(":scope > div")
  const first = button(page, "강변 조사")
  const second = button(page, "숲길 조사")
  const initial = "강변 표지판 위치를 알려 주세요."
  const question = "숲길 입구는 어디인가요?"

  // 이미 작성한 Local 초안으로 돌아올 때가 아니라 전송할 때 확인한다.
  await expect(button(page, "Worktree 만들기")).toBeEnabled()
  await create(page, "숲길 조사")
  await input.fill(question)
  await button(page, "새 작업").click()
  await create(page, "강변 조사")
  await expect(main).toContainText(`Local · ${source}`)
  await expect(input).toHaveValue("")
  await input.fill(initial)
  await send.click()
  await expect.poll(() => chat.calls.length).toBe(1)
  expect(JSON.stringify(chat.calls[0]?.messages.at(-1)?.content)).toContain(initial)
  chat.chunk(0, "강변 표지판은")
  await expect(history).toContainText("강변 표지판은")
  await expect(input).toHaveValue("")
  await input.fill("다음 강변 질문")

  async function onlyFirstRunning() {
    await expect(first).toHaveAccessibleDescription(/^실행 중 · Local/)
    await expect(second).toHaveAccessibleDescription(/^대기 중 · Local/)
    await expect(main.getByText("저장된 대화가 없습니다.", { exact: true })).toBeVisible()
    expect(chat.closed(0)).toBe(false)
    expect(chat.calls).toHaveLength(1)
  }

  async function askToSend() {
    await second.click()
    await expect(second).toHaveAttribute("aria-current", "true")
    await expect(main).toContainText(`Local · ${source}`)
    await expect(input).toHaveValue(question)
    await expect(send).toBeEnabled()
    await onlyFirstRunning()
    await send.click()
    const panel = await prompt(app, "같은 폴더에서 작업을 계속할까요?")
    expect(await field(panel, "작업 위치").textContent()).toBe(source)
    await expect(field(panel, "실행 중인 세션")).toHaveText("강변 조사")
    await expect(field(panel, "새 요청 세션")).toHaveText("숲길 조사")
    await expect(panel.locator("main p")).toHaveText(
      "여러 세션이 같은 파일을 변경하면 충돌할 수 있습니다. 가능하면 별도 Worktree에서 시작하세요.",
    )
    await onlyFirstRunning()
    return panel
  }

  const warning = await askToSend()
  await warning.screenshot({ path: info.outputPath("local-conflict.png") })
  await answer(warning, "Local 계속", false)
  await expect(send).toBeEnabled()
  await expect(input).toHaveValue(question)
  await onlyFirstRunning()
  chat.chunk(0, " 다리 옆")
  await first.click()
  await expect(input).toHaveValue("다음 강변 질문")
  await expect(history).toContainText("강변 표지판은 다리 옆")
  await expect(button(page, "중단")).toBeEnabled()

  await answer(await askToSend(), "Local 계속", true, onlyFirstRunning)
  await expect.poll(() => chat.calls.length).toBe(2)
  expect(JSON.stringify(chat.calls[1]?.messages.at(-1)?.content)).toContain(question)
  expect(JSON.stringify(chat.calls[1]?.messages)).not.toContain("강변")
  await expect(first).toHaveAccessibleDescription(/^실행 중 · Local/)
  await expect(second).toHaveAccessibleDescription(/^실행 중 · Local/)
  await expect(input).toHaveValue("")
  chat.finish(0, "입니다.")
  await expect(first).toHaveAccessibleDescription(/^완료 · Local/)
  await expect(button(page, "중단")).toBeEnabled()
  chat.finish(1, "숲길 입구는 북쪽입니다.")
  await expect(second).toHaveAccessibleDescription(/^완료 · Local/)
  await expect(messages).toHaveText([question, "숲길 입구는 북쪽입니다."])
  await first.click()
  await expect(input).toHaveValue("다음 강변 질문")
  await expect(messages).toHaveText([initial, "강변 표지판은 다리 옆입니다."])
  expect(chat.calls).toHaveLength(2)
})

test("R03-AC2·4·7 / AT03 같은 저장소의 Local과 Worktree에서 동시 작업한 뒤 원래 대화와 초안을 다시 연다", async ({
  home,
  project,
  agent,
  ompEnv,
  chat,
  launch,
}, info) => {
  const source = join(project, "source")
  const { git } = await repository(home, source)
  const env = { ...ompEnv, ProgramFiles: process.env.ProgramFiles ?? "C:\\Program Files" }
  const app = await launch("ko", env)
  let page = await connect(app, source)
  const local = { name: "산책로", kind: "Local", branch: "main", path: source }
  const branch = "topic/river"
  await create(page, local.name)
  await button(page, "새 작업").click()
  await button(page, "Worktree 만들기").click()
  await page.getByRole("textbox", { name: "새 브랜치" }).fill(branch)
  await button(page, "만들고 시작").click()
  const panel = await prompt(app, "새 Worktree를 만들고 신뢰할까요?")
  expect(await field(panel, "원본 경로").textContent()).toBe(source)
  expect(await field(panel, "브랜치").textContent()).toBe(branch)
  expect(await field(panel, "시작 커밋").textContent()).toBe(git("rev-parse", "HEAD"))
  const target = await field(panel, "대상 경로").textContent()
  if (!target || dirname(target) !== project || !target.startsWith(join(project, "omp-")))
    throw Error("격리된 새 작업 경로가 아닙니다.")
  await answer(panel, "신뢰하고 만들기")
  await expect(page.getByRole("main")).toContainText(target)
  expect(git("worktree", "list", "--porcelain").split(/\r?\n/)).toContain(
    `worktree ${target.replaceAll("\\", "/")}`,
  )
  const tree = { name: "강변", kind: "Worktree", branch, path: target }
  await button(page, "새 세션 메뉴").click()
  await page.getByRole("menuitem", { name: "이름 변경" }).click()
  const title = page.getByRole("textbox", { name: "세션 이름" })
  await title.fill(tree.name)
  await title.press("Enter")

  const input = () => page.getByRole("textbox", { name: "메시지", exact: true })
  const history = () => page.getByRole("region", { name: "대화 이력" })
  async function selected(item: typeof local) {
    const main = page.getByRole("main")
    await expect(button(page, item.name)).toHaveAttribute("aria-current", "true")
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(item.name)
    await expect(main).toContainText(`${item.kind} · ${item.path}`)
    await expect(page.getByRole("banner").getByText(item.branch, { exact: true })).toBeVisible()
    await expect(main.getByRole("combobox", { name: "모델", exact: true })).toHaveAttribute(
      "title",
      "vllm/alpha",
    )
    return page.evaluate(async () => {
      const reply = await window.desktop.project.list()
      if (!reply.ok || !reply.data.selectedSessionId) throw Error("선택한 세션이 없습니다.")
      return reply.data.selectedSessionId
    })
  }
  async function send(item: typeof local, index: number) {
    const id = await selected(item)
    await expect(input()).toHaveValue("")
    await input().fill(`${item.name} 질문`)
    await button(page, "전송").click()
    await expect.poll(() => chat.calls.length).toBe(index + 1)
    const call = chat.calls[index]
    expect(call?.model).toBe("alpha")
    expect(call?.tools).toBeUndefined()
    expect(JSON.stringify(call?.messages.at(-1)?.content)).toContain(`${item.name} 질문`)
    await expect(input()).toHaveValue("")
    chat.chunk(index, `${item.name} 답변`)
    await expect(history()).toContainText(`${item.name} 답변`)
    await input().fill(`${item.name} 초안`)
    return { ...item, id }
  }

  const first = await send(tree, 0)
  await button(page, local.name).click()
  const second = await send(local, 1)
  expect(first.id).not.toBe(second.id)
  expect(JSON.stringify(chat.calls[1]?.messages)).not.toContain(tree.name)
  await expect(button(page, tree.name)).toHaveAccessibleDescription(/^실행 중 · Worktree/)
  await expect(button(page, local.name)).toHaveAccessibleDescription(/^실행 중 · Local/)
  await expect(history()).not.toContainText(tree.name)
  await page.screenshot({ path: info.outputPath("parallel-running.png") })

  // 나중에 보낸 Local이 백그라운드에서 먼저 끝나도 보고 있는 Worktree는 계속 실행된다.
  await button(page, tree.name).click()
  await expect(input()).toHaveValue(`${tree.name} 초안`)
  chat.finish(1, " 끝")
  await expect(button(page, local.name)).toHaveAccessibleDescription(/^완료 · Local/)
  await expect(button(page, "중단")).toBeEnabled()
  await expect(history()).toContainText(`${tree.name} 답변`)
  await expect(history()).not.toContainText(local.name)
  chat.finish(0, " 끝")
  await expect(button(page, tree.name)).toHaveAccessibleDescription(/^완료 · Worktree/)

  async function verify(item: typeof first) {
    expect(await selected(item)).toBe(item.id)
    await expect(input()).toHaveValue(`${item.name} 초안`)
    await expect(history().getByRole("article").locator(":scope > div")).toHaveText([
      `${item.name} 질문`,
      `${item.name} 답변 끝`,
    ])
  }
  await verify(first)
  await button(page, local.name).click()
  await verify(second)
  await app.close()

  // Desktop의 선택 ID와 별개로 OMP 원본의 실제 cwd와 ID도 대조한다.
  const store = join(agent, "sessions")
  async function originals() {
    const files = (await readdir(store, { recursive: true })).filter((f) => f.endsWith(".jsonl"))
    expect(files).toHaveLength(2)
    const ids = new Map<string, string>()
    for (const file of files) {
      const data = await readFile(join(store, file), "utf8")
      const header = JSON.parse(data.split("\n", 2)[1] ?? "")
      const item = header.cwd === source ? local : tree
      expect(header).toMatchObject({ type: "session", cwd: item.path })
      expect(file.endsWith(`${header.id}.jsonl`)).toBe(true)
      expect(data).toContain(`${item.name} 질문`)
      expect(data).toContain(`${item.name} 답변 끝`)
      ids.set(item.kind, header.id)
    }
    expect(ids.size).toBe(2)
    expect(ids.get("Local")).not.toBe(ids.get("Worktree"))
    return ids
  }
  const saved = await originals()
  const reopened = await launch("ko", env)
  page = await reopened.firstWindow()
  await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
  for (const item of [first, second]) {
    await button(page, item.name).click()
    await verify(item)
    await page.screenshot({ path: info.outputPath(`parallel-reopened-${item.kind}.png`) })
  }
  await reopened.close()
  expect(await originals()).toEqual(saved)
  expect(chat.calls).toHaveLength(2)
})
