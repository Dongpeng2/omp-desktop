import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitCommand } from "../../src/main/git/command"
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

test("R08-AC2 Git 비교 의견은 취소와 외부 수정 뒤 보존하고 새 비교에서 승인한 줄만 초안에 추가한다", async ({
  chat,
  launch,
  ompEnv,
  project,
}, info) => {
  const { executable, args, options } = gitCommand(project)
  const git = (...command: string[]) => execFileSync(executable, [...args, ...command], options)
  git("init", "--template=", "-q", "-b", "main")
  const path = "src/sample.ts"
  const file = join(project, path)
  await mkdir(join(project, "src"))
  await writeFile(file, "// 앞줄\nrun(1)\n// 뒷줄\n", { flag: "wx" })
  git("add", "--", path)
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base")
  const index = join(project, ".git", "index")
  const before = await readFile(index)
  const original = "// 앞줄\nrun(3)\n// 뒷줄\n"
  const external = "// 앞줄\nrun(3)\nrun(5)\n// 뒷줄\n"
  await writeFile(file, original)

  const app = await launch("ko", ompEnv)
  const page = await connect(app, project)
  const target = "실행 횟수 변경"
  await create(page, target)
  const input = page.getByLabel("메시지", { exact: true })
  const prior = "실행 조건은 유지해 주세요."
  await input.fill(prior)
  const changes = page.getByRole("tab", { name: "변경 사항", exact: true })
  if (!(await changes.isVisible())) await button(page, "오른쪽 패널").click()
  await changes.click()
  const panel = page.getByRole("tabpanel", { name: "변경 사항" })
  await button(page, "Git 변경").click()
  const entry = button(page, `미스테이징: ${path}`)
  await entry.click()
  await expect(panel).toContainText("run(1)")
  await expect(panel).toContainText("run(3)")
  await panel.screenshot({ path: info.outputPath("diff-before.png") })

  const dialog = page.getByRole("dialog", { name: "코드에 의견 달기" })
  const note = dialog.getByRole("textbox", { name: "수정 요청" })
  const request = "횟수를 인자로 받아 주세요."
  const review = button(page, "초안 검토")
  async function inspect(location: string, code: string) {
    await expect(dialog).toContainText(target)
    await expect(dialog).toContainText(location)
    await expect(dialog.getByText(code, { exact: true })).toBeVisible()
    await expect(note).toHaveValue(request)
    await review.click()
    const confirm = await prompt(app, "코드와 의견을 채팅 초안에 추가할까요?")
    await expect(field(confirm, "세션")).toHaveText(target)
    expect((await field(confirm, "작업 위치").textContent()) === project).toBe(true)
    await expect(field(confirm, "Git 변경 · 줄:열 (− 이전, + 이후)")).toHaveText(location)
    const draft = [prior, "", location, "```", code, "```", request].join("\n")
    expect(await field(confirm, "저장할 초안 전체").textContent()).toBe(
      draft.replaceAll("\n", "⟦U+000A⟧\n"),
    )
    await expect(input).toHaveValue(prior)
    return { confirm, draft }
  }

  await button(page, "삭제한 2줄에 의견 달기").click()
  await note.fill(request)
  const removed = "src/sample.ts:2:1–2:7 (Index → Worktree, −)"
  await answer((await inspect(removed, "run(1)")).confirm, "초안에 추가", false)
  await expect(dialog.getByRole("status")).toHaveText("초안에 추가하지 않았습니다.")
  await expect(note).toHaveValue(request)
  await expect(input).toHaveValue(prior)
  expect(chat.calls.length).toBe(0)
  expect(await readFile(file, "utf8")).toBe(original)
  expect((await readFile(index)).equals(before)).toBe(true)

  // 선택한 인덱스 쪽은 그대로 두고 승인 직전 반대쪽만 바꾼다.
  const stale = await inspect(removed, "run(1)")
  await answer(stale.confirm, "초안에 추가", true, () => writeFile(file, external))
  await expect(dialog.getByRole("alert")).toHaveText(
    "파일이나 초안이 바뀌었습니다. 원문을 다시 선택하세요.",
  )
  await expect(note).toHaveValue(request)
  await expect(input).toHaveValue(prior)
  expect(chat.calls.length).toBe(0)
  await dialog.screenshot({ path: info.outputPath("diff-stale.png") })
  await dialog.getByRole("button", { name: "취소", exact: true }).click()
  await panel.getByRole("button", { name: "새로 고침" }).click()
  await entry.click()
  await expect(panel).toContainText("run(5)")
  await panel.screenshot({ path: info.outputPath("diff-refreshed.png") })
  await button(page, "추가한 3줄에 의견 달기").click()
  await note.fill(request)
  const { confirm, draft } = await inspect("src/sample.ts:3:1–3:7 (Index → Worktree, +)", "run(5)")
  await confirm.screenshot({
    path: info.outputPath("diff-confirm.png"),
    mask: [field(confirm, "작업 위치")],
  })
  await answer(confirm, "초안에 추가")
  await expect(dialog).toHaveCount(0)
  await button(page, "오른쪽 패널").click()
  await expect(input).toHaveValue(draft)
  await expect(input).toBeEditable()
  await input.screenshot({ path: info.outputPath("diff-draft.png") })
  await button(page, "새 작업").click()
  await expect(button(page, "Local 세션 시작")).toBeVisible()
  await button(page, target).click()
  await expect(button(page, target)).toHaveAttribute("aria-current", "true")
  await expect(input).toHaveValue(draft)
  await expect(page.getByText("저장된 대화가 없습니다.", { exact: true })).toBeVisible()
  expect(chat.calls.length).toBe(0)
  expect(await readFile(file, "utf8")).toBe(external)
  expect((await readFile(index)).equals(before)).toBe(true)
})
