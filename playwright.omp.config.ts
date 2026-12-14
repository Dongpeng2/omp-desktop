import { defineConfig } from "@playwright/test"
import base from "./playwright.config"

export default defineConfig(base, {
  testDir: "tests/omp",
  outputDir: "test-results/omp",
  timeout: 90_000,
  expect: { timeout: 30_000 },
})
