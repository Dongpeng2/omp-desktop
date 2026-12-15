import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "electron-vite"
import type { UserConfig } from "vite"

function helpers(): UserConfig {
  const define: Record<string, string> = {}
  const plugins: NonNullable<UserConfig["plugins"]> = []
  for (const [name, folder, key] of [
    ["mutation", "protection", "__MUTATION_SHA256__"],
    ["terminal-job", "terminal", "__TERMINAL_JOB_SHA256__"],
  ] as const) {
    const temp = mkdtempSync(join(tmpdir(), `omp-${name}-`))
    try {
      const dir = join(temp, "helper")
      const sha256 = execFileSync(process.execPath, [`scripts/build-${name}.mjs`, dir], {
        encoding: "utf8",
        windowsHide: true,
      })
      const source = readFileSync(join(dir, `${name}.exe`))
      define[key] = JSON.stringify(sha256)
      plugins.push({
        name,
        buildStart() {
          this.emitFile({ type: "asset", fileName: `${folder}/${name}.exe`, source })
        },
      })
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
  return { define, plugins }
}

export default defineConfig({
  main: {
    ...helpers(),
    build: {
      externalizeDeps: false,
      rollupOptions: {
        input: { index: "src/main/index.ts", pty: "src/main/terminal/pty.ts" },
        output: { entryFileNames: "[name].js" },
      },
    },
  },
  preload: {
    build: {
      externalizeDeps: false,
      isolatedEntries: true,
      rollupOptions: {
        input: { index: "src/preload/index.ts", consent: "src/preload/consent.ts" },
        output: { entryFileNames: "[name].js" },
      },
    },
  },
  renderer: { plugins: [react(), tailwindcss()] },
})
