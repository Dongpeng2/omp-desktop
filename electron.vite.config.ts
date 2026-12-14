import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "electron-vite"
import type { UserConfig } from "vite"

function mutation(): UserConfig {
  const temp = mkdtempSync(join(tmpdir(), "omp-mutation-"))
  try {
    const dir = join(temp, "helper")
    const sha256 = execFileSync(process.execPath, ["scripts/build-mutation.mjs", dir], {
      encoding: "utf8",
      windowsHide: true,
    })
    const source = readFileSync(join(dir, "mutation.exe"))
    return {
      define: { __MUTATION_SHA256__: JSON.stringify(sha256) },
      plugins: [
        {
          name: "mutation",
          buildStart() {
            this.emitFile({ type: "asset", fileName: "protection/mutation.exe", source })
          },
        },
      ],
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export default defineConfig({
  main: { ...mutation(), build: { externalizeDeps: false } },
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
