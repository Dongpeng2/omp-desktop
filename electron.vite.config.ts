import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "electron-vite"
import type { UserConfig } from "vite"

function terminalJob(): UserConfig {
  const temp = mkdtempSync(join(tmpdir(), "omp-terminal-"))
  try {
    const dir = join(temp, "helper")
    const sha256 = execFileSync(process.execPath, ["scripts/build-terminal-job.mjs", dir], {
      encoding: "utf8",
      windowsHide: true,
    })
    const source = readFileSync(join(dir, "terminal-job.exe"))
    return {
      define: { __TERMINAL_JOB_SHA256__: JSON.stringify(sha256) },
      plugins: [
        {
          name: "terminal-job",
          buildStart() {
            this.emitFile({ type: "asset", fileName: "terminal/terminal-job.exe", source })
          },
        },
      ],
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export default defineConfig({
  main: {
    ...terminalJob(),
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
      rollupOptions: {
        input: { index: "src/preload/index.ts", consent: "src/preload/consent.ts" },
        output: { entryFileNames: "[name].js" },
      },
    },
  },
  renderer: { plugins: [react(), tailwindcss()] },
})
