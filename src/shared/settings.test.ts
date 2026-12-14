import { expect, test } from "vitest"
import { defaults, settingsSchema } from "./settings"

test("R01-AC6 / R15-AC2 설정을 읽을 때 같은 조합을 두 명령에 부여할 수 없다", () => {
  const shortcuts = { ...defaults.shortcuts, settings: defaults.shortcuts.palette }
  expect(settingsSchema.safeParse({ ...defaults, shortcuts }).success).toBe(false)
})
