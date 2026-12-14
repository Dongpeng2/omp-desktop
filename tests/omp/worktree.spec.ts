import { execFileSync } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promptPath } from "../../src/main/prompt-path"
import { button, connect, dialogs } from "./actions"
import { expect, expectedRuntime, test } from "./environment"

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
  execute(trigger)
  await button(page, "Worktree 만들기").click()
  await page.getByRole("textbox", { name: "새 브랜치" }).fill("topic/one")
  await button(page, "만들고 시작").click()
  await expect(page.getByRole("main")).toContainText("미등록 Worktree")
  const detail = await app.evaluate(() => String(Reflect.get(globalThis, "confirmation")))
  const source = promptPath(workspace)
  expect(source.replaceAll("\n", "")).toBe(workspace)
  expect(detail).toContain(`원본 경로:\n${source}\n\n`)
  expect(git("worktree", "list", "--porcelain")).toContain("refs/heads/topic/one")
  await expect(button(page, "새 세션 메뉴")).toHaveCount(0)
  execute("DROP TRIGGER interrupt")
  app = await launch("ko", env)
  page = await app.firstWindow()
  await dialogs(app, workspace)
  await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
  await expect(page.getByRole("main")).toContainText("topic/one")
  await button(page, "확인하고 연결").click()
  await expect(page.getByRole("main")).toContainText("vllm/alpha")
  await expect(page.getByRole("main")).toContainText("Worktree")
  const rows = git("worktree", "list", "--porcelain")
    .split(/\r?\n/)
    .filter((row) => row.startsWith("worktree "))
  expect(rows).toHaveLength(2)
  const dir = rows[1]?.slice(9).replaceAll("/", "\\") ?? ""
  const target = promptPath(dir)
  expect(target.replaceAll("\n", "")).toBe(dir)
  const reconnect = await app.evaluate(() => String(Reflect.get(globalThis, "confirmation")))
  for (const prompt of [detail, reconnect]) {
    expect(prompt.split("\n\n")).toEqual([
      `원본 경로:\n${source}`,
      `대상 경로:\n${target}`,
      `브랜치: topic/one\n시작 커밋: ${oid}`,
      expect.stringContaining("필터"),
    ])
  }
  await expect(page.getByRole("main")).toContainText(dir)
  expect(await readFile(join(dir, "hello.txt"), "utf8")).toBe("initial")
  expect(await readFile(file, "utf8")).toBe("local")
  expect(git("show", ":hello.txt")).toBe("staged")
  expect(git("branch", "--show-current")).toBe("main")
  await page.screenshot({ path: info.outputPath("worktree.png") })
})
