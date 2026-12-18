import { expect, test } from "vitest"
import { inspectSkillDocument } from "./skill-document"

test("R12-AC4 빈 파일과 머리말 없는 본문을 구분한다", () => {
  expect(inspectSkillDocument("")).toBe("empty")
  expect(inspectSkillDocument(" \n")).toBe("checked")
  expect(inspectSkillDocument("# 예시\n---\nname: body/only\n---")).toBe("checked")
})

test("R12-AC4 단순한 머리말에서 이름의 경로 구분자만 경고한다", () => {
  expect(inspectSkillDocument("---\nname: other\ndescription: one/two\n---")).toBe("checked")
  expect(inspectSkillDocument("---\nname: no-description\n---\nname: body/path")).toBe("checked")
  expect(inspectSkillDocument("---\ndescription: no-name\n---\n본문")).toBe("checked")
  expect(inspectSkillDocument("---\nname: one/two\n---\n본문")).toBe("separator")
  expect(inspectSkillDocument("---\nname: one\\two\n---")).toBe("separator")
  expect(inspectSkillDocument("---\nname: X:\\example\n---")).toBe("separator")
  expect(inspectSkillDocument("---\nname: -tool/task\n---")).toBe("separator")
  expect(inspectSkillDocument("---\nname: '가\\나'\n---")).toBe("separator")
  expect(inspectSkillDocument('---\nname: "가/나"\n---')).toBe("separator")
})

test("R12-AC4 인코딩과 머리말이 불확실하면 경로 구분자 경고도 보류한다", () => {
  const header = "---\nname: bad/path\n---"
  for (const text of [
    `\uFEFF${header}`,
    header.replaceAll("\n", "\r\n"),
    `<!-- 주석 -->\n${header}`,
    "---\nname: bad/path",
    `${header}suffix`,
    "---\nname: bad/path\nname: other\n---",
    "---\nname: bad/path\ndescription: a\ndescription: b\n---",
    "---\nname: bad/path\ndescription: 복구: 대상\n---",
    "---\nname: bad/path\n\tkey: value\n---",
    "---\nname: ok # not/a/name\n---",
    "---\nname: 'ok<!-- / -->'\n---",
    '---\nname: "a\\tb"\n---',
    "---\nname: [bad/path]\n---",
    "---\nname: |\n  bad/path\n---",
    "---\ndescription: &alias bad/path\nname: *alias\n---",
    "---\nname: false\n---",
    "---\nname: 123\n---",
    "---\nname: .25\n---",
  ]) {
    expect(inspectSkillDocument(text)).toBe("unknown")
  }
})
