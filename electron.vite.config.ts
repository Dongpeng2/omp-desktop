import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "electron-vite"

export default defineConfig({
  main: { build: { externalizeDeps: false } },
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
