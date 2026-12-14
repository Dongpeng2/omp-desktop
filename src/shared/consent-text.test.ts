import { expect, test } from "vitest"
import { consentText } from "./consent-text"

test("R02-AC5·R03-AC2 짧거나 긴 경로를 개행이나 생략 없이 표시한다", () => {
  const project = "D:\\한글 &(Trial)!\\Demo/"
  const path = `${project}${"x".repeat(120)}Name\\${"한".repeat(20)}`
  expect(consentText(project)).toBe(project)
  expect(consentText(path)).toBe(path)
})

test("R02-AC5 한글 자모·결합 문자·서로게이트 묶음을 나누지 않는다", () => {
  for (const cluster of [
    "한".normalize("NFD"),
    "e\u0301",
    "\u231a",
    "\u{20000}",
    "\u{1F469}\u200d\u{1F4BB}",
  ]) {
    const name = `${"a".repeat(39)}${cluster}${"폴".repeat(19)}더 `
    expect(consentText(name)).toBe(name)
  }
})

test("R02-AC5·R03-AC9 위조 필드·방향 반전·고립 문자는 원본의 가시 표기와 구분된다", () => {
  const value = "name\nID: x\u202eexe\u200b\ud800"
  const shown = "name⟦U+000A⟧ID: x⟦U+202E⟧exe⟦U+200B⟧⟦U+D800⟧"
  expect(consentText(value)).toBe(shown)
  expect(consentText(shown)).not.toBe(shown)
})
