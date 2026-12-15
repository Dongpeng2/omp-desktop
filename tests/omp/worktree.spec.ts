import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { test as desktop, expect, expectedRuntime } from "./environment"

const test = desktop.extend({
  workspace: async ({ browserName }, use) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), `omp-tree-${browserName}-`))
    try {
      const local = join(root, "main")
      await mkdir(local)
      await use(local)
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
})

test("R03-AC2 Git 체크아웃 후 중단한 Worktree를 재시작 뒤 확인하고 원래 작업 폴더와 분리한다", async ({
  home,
  workspace,
  launch,
  ompEnv,
}, info) => {
  test.setTimeout(180000)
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
