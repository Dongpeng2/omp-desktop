import { expect, test } from "vitest"
import { defaults, settingsSchema } from "./settings"

test("R01-AC6 / R15-AC2 설정을 읽을 때 같은 조합을 두 명령에 부여할 수 없다", () => {
  const shortcuts = { ...defaults.shortcuts, settings: defaults.shortcuts.palette }
  expect(settingsSchema.safeParse({ ...defaults, shortcuts }).success).toBe(false)
})

test("R01-AC2·R15-AC2 오른쪽 TODO 선택은 이전 탭과 함께 읽되 알 수 없는 탭은 거절한다", () => {
  for (const tab of ["changes", "files", "agents", "todo"]) {
    const settings = { ...defaults, layout: { ...defaults.layout, tab } }
    expect(settingsSchema.parse(settings)).toEqual(settings)
  }
  expect(
    settingsSchema.safeParse({ ...defaults, layout: { ...defaults.layout, tab: "unknown" } })
      .success,
  ).toBe(false)
})
