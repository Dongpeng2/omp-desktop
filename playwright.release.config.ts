import { defineConfig } from "@playwright/test"
import base from "./playwright.omp.config"

export default defineConfig(base, { testDir: "tests/release", outputDir: "test-results/release" })
