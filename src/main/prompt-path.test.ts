import { expect, test } from "vitest"
import { promptPath } from "./prompt-path"

test("R02-AC5·R03-AC2 짧은 경로는 유지하고 긴 경로는 마지막 구분자 뒤부터 나눈다", () => {
  const project = "D:\\한글 &(Trial)!\\Demo/"
  const part = "x".repeat(40)
  const path = `${project}${part.repeat(3)}Name\\${"한".repeat(20)}`
  expect(promptPath(project)).toBe(project)
  const shown = promptPath(path)
  expect(shown).toBe(`${project}\n${part}\n${part}\n${part}\nName\\\n${"한".repeat(20)}`)
  expect(shown.replaceAll("\n", "")).toBe(path)
})

test("R02-AC5 긴 경로에서 한글 자모·결합 문자·서로게이트 묶음을 나누지 않는다", () => {
  const full = "a".repeat(39)
  for (const cluster of [
    "한".normalize("NFD"),
    "e\u0301",
    "\u{20000}",
    "\u{1F469}\u200d\u{1F4BB}",
  ]) {
    const name = `${full}${cluster}${"폴".repeat(19)}더 `
    const shown = promptPath(name)
    expect(shown).toBe(`${full}\n${cluster}${"폴".repeat(19)}\n더 `)
    expect(shown.replaceAll("\n", "")).toBe(name)
  }
})
