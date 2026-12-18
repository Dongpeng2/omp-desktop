import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect, create } from "./actions"
import { expect, test } from "./chat-fixture"

test("R08-AC2 편집기 선택과 의견을 승인한 대화의 초안에만 추가하고 전송하지 않는다", async ({
  chat,
  launch,
  ompEnv,
  project,
}, info) => {
  const file = join(project, "sample.ts")
  const original = "// 앞줄\r\nrun(3)\r\n// 뒷줄\r\n"
  await writeFile(file, original, { flag: "wx" })
  const app = await launch("ko", ompEnv)
  const page = await connect(app, project)
  const input = page.getByLabel("메시지", { exact: true })
  const other = "문서 검토"
  const otherDraft = "문서의 예시를 확인해 주세요."
  await create(page, other)
  await input.fill(otherDraft)
  await button(page, "새 작업").click()
  const target = "실행 횟수 검토"
  const prior = "실행 조건은 유지해 주세요."
  await create(page, target)
  await expect(input).toHaveValue("")
  await input.fill(prior)

  const files = page.getByRole("tab", { name: "파일", exact: true })
  if (!(await files.isVisible())) await button(page, "오른쪽 패널").click()
  await files.click()
  await button(page, "sample.ts").click()
  const editor = page.getByRole("dialog", { name: "파일 편집기" })
  const text = editor.getByRole("textbox", { name: "파일 내용" })
  await expect(text).toHaveValue("// 앞줄\nrun(3)\n// 뒷줄\n")
  const comment = button(page, "선택에 의견 달기")
  await text.press("Control+Home")
  await expect(comment).toBeDisabled()
  await text.press("ArrowDown")
  await text.press("Shift+End")
  await expect(comment).toBeEnabled()
  await editor.screenshot({ path: info.outputPath("editor-selection.png") })
  await comment.click()
  const dialog = page.getByRole("dialog", { name: "코드에 의견 달기" })
  const note = dialog.getByRole("textbox", { name: "수정 요청" })
  const request = "횟수를 인자로 받아 주세요."
  const location = "sample.ts:2:1–2:7"
  const draft = [prior, "", location, "```", "run(3)", "```", request].join("\n")
  await expect(dialog).toContainText(target)
  await expect(dialog).toContainText(location)
  await expect(dialog.getByText("run(3)", { exact: true })).toBeVisible()
  await note.fill(request)
  const review = button(page, "초안 검토")
  const title = "코드와 의견을 채팅 초안에 추가할까요?"
  await review.click()
  await answer(await prompt(app, title), "초안에 추가", false)
  await expect(dialog.getByRole("status")).toHaveText("초안에 추가하지 않았습니다.")
  await expect(note).toHaveValue(request)
  await expect(input).toHaveValue(prior)
  expect(chat.calls).toHaveLength(0)

  await review.click()
  const confirm = await prompt(app, title)
  await expect(field(confirm, "세션")).toHaveText(target)
  expect(await field(confirm, "작업 위치").textContent()).toBe(project)
  await expect(field(confirm, "편집기 · 줄:열")).toHaveText(location)
  expect(await field(confirm, "저장할 초안 전체").textContent()).toBe(
    draft.replaceAll("\n", "⟦U+000A⟧\n"),
  )
  await expect(confirm.getByRole("alertdialog")).toContainText(/일반 텍스트.*전송하지 않습니다/)
  await expect(input).toHaveValue(prior)
  await answer(confirm, "초안에 추가")
  await expect(dialog).toHaveCount(0)
  await editor.getByRole("button", { name: "닫기", exact: true }).click()
  await expect(editor).toHaveCount(0)
  await button(page, "오른쪽 패널").click()
  await expect(input).toHaveValue(draft)
  await expect(input).toBeEditable()
  await input.screenshot({ path: info.outputPath("editor-draft.png") })

  async function reopen(session: string, expected: string) {
    await button(page, session).click()
    await expect(button(page, session)).toHaveAttribute("aria-current", "true")
    await expect(input).toHaveValue(expected)
    await expect(page.getByText("저장된 대화가 없습니다.", { exact: true })).toBeVisible()
  }
  await reopen(other, otherDraft)
  await reopen(target, draft)
  expect(chat.calls).toHaveLength(0)
  expect(await readFile(file, "utf8")).toBe(original)
})
