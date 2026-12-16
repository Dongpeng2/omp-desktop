import assert from "node:assert/strict"
import test from "node:test"
import { quickChanges } from "../windows-scope.mjs"

function change(path, status = "M", mode = "100644") {
  return `:${status === "A" ? "000000" : "100644"} ${mode} 0123456 abcdef0 ${status}\0${path}\0`
}

const ui = change("src/renderer/Panels.tsx")

test("문서와 화면 표시만 추가·수정하면 Desktop 한 작업을 선택한다", () => {
  const docs = change("docs/work-log/기록.md", "A") + change("docs/work-log/assets/화면.png")
  assert.ok(quickChanges(docs + ui + change("src/renderer/Panels.test.tsx")))
  assert.ok(
    quickChanges(change("src/renderer/session-list.css") + change("tests/e2e/workspace.spec.ts")),
  )
})

test("일반 변경에 위험 경로 하나만 섞여도 전체를 검사한다", () => {
  for (const path of [
    "src/main/files/document.ts",
    "src/renderer/FileEditor.tsx",
    "src/renderer/RetainedDrafts.tsx",
    "src/renderer/ToolRequestDialog.tsx",
    "src/renderer/ToolActivity.tsx",
    "src/renderer/SessionList.tsx",
    "src/renderer/Usage.tsx",
    "src/renderer/Palette.tsx",
    "src/renderer/useChat.ts",
    "src/renderer/NewPanel.tsx",
    "scripts/installer.mjs",
    ".github/workflows/windows.yml",
    "tests/omp/notifications.spec.ts",
    "tests/e2e/desktop.ts",
    "pnpm-lock.yaml",
    "source\ndocs/readme.md",
  ])
    assert.equal(quickChanges(ui + change(path)), false, path)
})

test("삭제와 추가로 분해한 이름 변경·링크·불완전한 차이는 간소화하지 않는다", () => {
  assert.equal(
    quickChanges(change("src/main/files.ts", "D", "000000") + change("docs/a.md", "A")),
    false,
  )
  assert.equal(quickChanges(change("docs/a.md", "A", "120000")), false)
  assert.equal(quickChanges(change("docs/a.md", "T")), false)
  assert.equal(quickChanges(""), false)
  assert.equal(quickChanges(ui.slice(0, -1)), false)
  assert.equal(quickChanges(ui + "bad\0docs/a.md\0"), false)
})
