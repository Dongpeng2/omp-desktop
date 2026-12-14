import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test as desktop } from "../e2e/desktop"

export { expect } from "../e2e/desktop"
export const expectedVersion = process.env.OMP_TEST_VERSION ?? "19.6.0"
if (!/^\d+\.\d+\.\d+$/.test(expectedVersion)) throw new Error("Invalid OMP_TEST_VERSION")
export const expectedRuntime = `OMP ${expectedVersion} · RPC-UI v2`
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
