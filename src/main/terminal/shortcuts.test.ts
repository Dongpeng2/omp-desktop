import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { Projects } from "../projects"
import { Shortcuts } from "./shortcuts"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-shortcuts-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  onTestFinished(() => db.close())
  const projects = new Projects(db)
  function workspace(name: string) {
    const root = join(dir, name)
    mkdirSync(root)
    return projects.accept(projects.candidate(root).candidateId).workspaceId
  }
  return {
    dir,
    db,
    shortcuts: new Shortcuts(db),
    first: workspace("하나"),
    second: workspace("둘"),
  }
}

test("R08-AC5 등록한 명령과 공백은 재시작 후에도 그 작업 폴더에서만 조회된다", () => {
  const { shortcuts, first, second, dir } = setup()
  const empty = shortcuts.list(first)
  expect(empty.items).toEqual([])
  shortcuts.save(first, empty.revision, "확인", " git status --short ")
  const saved = shortcuts.list(first)
  expect(saved.revision).toMatch(/^[a-f0-9]{64}$/)
  expect(saved.revision).not.toBe(empty.revision)
  expect(saved.items).toEqual([
    { id: expect.any(String), title: "확인", command: " git status --short ", revision: 1 },
  ])
  using reopened = openDatabase(dir)
  const restored = new Shortcuts(reopened)
  expect(restored.list(first)).toEqual(saved)
  expect(restored.list(second).items).toEqual([])
})

test("R08-AC5 편집·삭제·실행 선택은 같은 작업 폴더의 최신 목록에만 적용된다", () => {
  const { shortcuts, first, second, dir } = setup()
  const empty = shortcuts.list(first)
  shortcuts.save(first, empty.revision, "검사", "pnpm test")
  const saved = shortcuts.list(first)
  const item = saved.items[0]
  if (!item) throw new Error("명령 누락")
  const { id } = item
  expect(() => shortcuts.lookup(second, empty.revision, id)).toThrow("stale")
  expect(() => shortcuts.remove(second, empty.revision, id)).toThrow("stale")
  expect(() => shortcuts.save(second, empty.revision, "다른", "dir", id)).toThrow("stale")

  using db = openDatabase(dir)
  const other = new Shortcuts(db)
  other.save(first, saved.revision, "검사", "pnpm lint", id)
  expect(() => shortcuts.lookup(first, saved.revision, id)).toThrow("stale")
  expect(() => shortcuts.remove(first, saved.revision, id)).toThrow("stale")
  expect(() => shortcuts.save(first, saved.revision, "오래된", "dir", id)).toThrow("stale")
  expect(() => shortcuts.save(first, saved.revision, "오래된", "dir")).toThrow("stale")
  const edited = shortcuts.list(first)
  expect(shortcuts.lookup(first, edited.revision, id)).toEqual({
    ...item,
    command: "pnpm lint",
    revision: 2,
  })
  shortcuts.save(first, edited.revision, item.title, item.command, id)
  const reverted = shortcuts.list(first)
  expect(reverted.revision).not.toBe(saved.revision)
  shortcuts.remove(first, reverted.revision, id)
  expect(shortcuts.list(first).items).toEqual([])
  expect(() => shortcuts.lookup(first, reverted.revision, id)).toThrow("stale")
})

test("R08-AC5 한 줄만 원문으로 저장하고 길이 초과·제어문자·인증값 입력은 거부한다", () => {
  const { shortcuts, first } = setup()
  const title = "가".repeat(100)
  const command = "𐀀".repeat(1024)
  const { revision } = shortcuts.list(first)
  for (const invalid of ["   ", "a\nb", "a\rb", "\t", "\0", "\x1b", "\u2028", "\u202e", "\ud800"]) {
    expect(() => shortcuts.save(first, revision, invalid, command)).toThrow("invalid")
    expect(() => shortcuts.save(first, revision, title, invalid)).toThrow("invalid")
  }
  expect(() => shortcuts.save(first, revision, `${title}가`, command)).toThrow("invalid")
  expect(() => shortcuts.save(first, revision, title, `${command}a`)).toThrow("invalid")
  for (const arg of [
    "--pass ",
    "--password=",
    "--secret:",
    "-Token ",
    "API_KEY=",
    "$env:GITHUB_TOKEN=",
    "'Authorization: Bearer '",
    "--user name:",
    "https://name:@example.invalid",
  ]) {
    expect(() => shortcuts.save(first, revision, title, `tool ${arg}`)).toThrow("invalid")
    expect(() => shortcuts.save(first, revision, arg, command)).toThrow("invalid")
  }
  shortcuts.save(first, revision, title, command)
  const saved = shortcuts.list(first)
  const item = saved.items[0]
  if (!item) throw new Error("명령 누락")
  expect(item).toMatchObject({ title, command })
  expect(() => shortcuts.save(first, saved.revision, title, "a\nb", item.id)).toThrow("invalid")
  expect(shortcuts.list(first)).toEqual(saved)
})

test("R08-AC5 저장소에서 명령이 바뀌거나 손상되면 기존 선택으로 조회할 수 없다", () => {
  const { db, shortcuts, first } = setup()
  shortcuts.save(first, shortcuts.list(first).revision, "확인", "dir")
  const saved = shortcuts.list(first)
  const item = saved.items[0]
  if (!item) throw new Error("명령 누락")
  db.exec("UPDATE terminalShortcuts SET command = 'pwd'")
  expect(() => shortcuts.lookup(first, saved.revision, item.id)).toThrow("stale")
  db.exec("UPDATE terminalShortcuts SET command = 'dir' || char(0) || 'pwd'")
  expect(() => shortcuts.lookup(first, saved.revision, item.id)).toThrow("io")
})
