import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  forbidOnly: true,
  use: { screenshot: "only-on-failure" },
})
