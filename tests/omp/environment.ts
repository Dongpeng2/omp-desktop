import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { type ElectronApplication, _electron as electron, type Page } from "playwright"
import { test as desktop, type desktopOptions, expect } from "../e2e/desktop"

export { expect } from "../e2e/desktop"
export const expectedVersion = process.env.OMP_TEST_VERSION ?? "19.6.0"
if (!/^\d+\.\d+\.\d+$/.test(expectedVersion)) throw new Error("Invalid OMP_TEST_VERSION")
export const expectedRuntime = `OMP 연결됨 · v${expectedVersion}`
export const test = desktop.extend<
  { agent: string; ompEnv: Record<string, string>; workspace: string },
  { nativeDir: string }
>({
  nativeDir: [
    async ({ browserName }, use) => {
      const dir = await mkdtemp(join(await realpath(tmpdir()), `omp-native-${browserName}-`))
      try {
        await use(dir)
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 })
      }
    },
    { scope: "worker" },
  ],
  agent: async ({ home }, use) => {
    const dir = join(home, "profile", ".omp", "agent")
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, "config.yml"),
      JSON.stringify({ mcp: { shared: false }, model: { default: "vllm/alpha" } }),
    )
    await use(dir)
  },
  workspace: async ({ home }, use) => {
    const root = join(home, "workspace")
    await mkdir(root)
    await use(root)
  },
  ompEnv: async ({ agent, nativeDir }, use) => {
    const windows = process.env.SystemRoot ?? "C:\\Windows"
    const system = join(windows, "System32")
    const exe =
      process.env.OMP_TEST_EXE ??
      execFileSync(join(system, "where.exe"), ["omp.exe"], { encoding: "utf8", cwd: system }).split(
        /\r?\n/,
      )[0]
    if (!exe) throw new Error("A signed installation of OMP is required")
    await writeFile(
      join(agent, "models.yml"),
      JSON.stringify({
        providers: {
          vllm: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            auth: "none",
            models: [
              {
                id: "alpha",
                name: "Alpha",
                reasoning: false,
                input: ["text", "image"],
                contextWindow: 128000,
                maxTokens: 4096,
              },
            ],
          },
        },
      }),
    )
    await use({
      PATH: [dirname(exe), system, join(system, "WindowsPowerShell", "v1.0")].join(";"),
      PI_NO_TITLE: "1",
      PI_NO_PTY: "1",
      PI_NATIVES_DIR: nativeDir,
      OMP_DAEMON_DIR: join(agent, "daemon"),
      OMP_DAEMON_IDLE_GRACE_MS: "30",
      AWS_EC2_METADATA_DISABLED: "true",
    })
  },
})

export async function inReleasedWindow<T>(
  launchOptions: ReturnType<typeof desktopOptions>,
  exe: string,
  assertActive: () => void,
  use: (app: ElectronApplication, page: Page) => Promise<T>,
) {
  assertActive()

  const app = await electron.launch(launchOptions)
  const child = app.process()
  let result: { value: T } | { failure: unknown }
  let pid: number | undefined
  try {
    pid = await app.evaluate(() => process.pid)
    const page = await app.firstWindow()
    await page.waitForLoadState("domcontentloaded")
    await page.emulateMedia({ colorScheme: null })
    assertActive()

    result = { value: await use(app, page) }
  } catch (failure) {
    result = { failure }
  }
  try {
    if ("failure" in result) {
      // 확인창을 승인하지 않는다. 닫힘은 제품에서 취소로 처리한다.
      await app.evaluate(async ({ BrowserWindow }) => {
        await Promise.all(
          BrowserWindow.getAllWindows()
            .filter((w) => w.isModal() && w.getParentWindow())
            .map(
              (w) =>
                new Promise<void>((resolve) => {
                  w.once("closed", () => resolve())
                  w.close()
                }),
            ),
        )
      })
    }
    await app.close()
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit")
    expect([child.exitCode, child.signalCode]).toEqual([0, null])
    const system = launchOptions.env.SystemRoot
    execFileSync(
      join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'; if ([Diagnostics.Process]::GetProcesses().Id -contains [int]$env:OMPD_PID) { exit 1 }; foreach ($p in [Diagnostics.Process]::GetProcessesByName('omp')) { if (!$p.HasExited -and (!$p.Path -or $p.Path -eq $env:OMP_TEST_EXE)) { exit 2 } }",
      ],
      {
        windowsHide: true,
        stdio: "ignore",
        env: { SystemRoot: system, OMP_TEST_EXE: exe, OMPD_PID: String(pid) },
      },
    )
  } catch (closeError) {
    if ("failure" in result)
      throw new AggregateError(
        [result.failure, closeError],
        "시험과 종료 확인이 모두 실패했습니다.",
      )
    throw closeError
  }
  if ("failure" in result) throw result.failure
  return result.value
}
