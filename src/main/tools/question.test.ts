import { expect, test } from "vitest"
import { question, validAnswer } from "../../shared/question"
import { DesktopError } from "../ipc"
import { parseQuestion } from "./question"

test("R05-AC3 실제 ask 폼의 한글 라벨과 기본 선택을 보존하고 값으로만 답한다", () => {
  const form = parseQuestion(`<form>
    <label>이름<input name="nick" required></label>
    <select name="lang" required>
      <option value="ko">한글</option><option value="en">영어</option>
    </select>
  </form>`)
  expect(form.items).toEqual([
    { kind: "text", name: "nick", label: "이름", required: true, value: "" },
    {
      kind: "select",
      name: "lang",
      label: "lang",
      required: true,
      multiple: false,
      options: [
        { label: "한글", value: "ko", selected: true },
        { label: "영어", value: "en", selected: false },
      ],
    },
  ])
  expect(validAnswer(form, { nick: "한글", lang: "ko" })).toBe(true)
  expect(validAnswer(form, { lang: "en" })).toBe(false)
  expect(validAnswer(form, { nick: " ", lang: "en" })).toBe(false)
  expect(validAnswer(form, { nick: "한글", lang: "한글" })).toBe(false)
  expect(validAnswer(form, { nick: "한글", lang: "en", extra: "" })).toBe(false)
})

test("R05-AC3 질문과 선택지 순서를 지키며 다중 선택지가 둘 이상일 때만 배열을 받는다", () => {
  const form = parseQuestion(`<form>
    <h2>구성 &amp; 범위</h2>
    <fieldset><legend>저장소</legend>
      <label><input type="radio" name="store" value="a" checked>로컬</label>
      <label><input type="radio" name="store" value="b" required>원격</label>
    </fieldset>
    <p>활성화할 기능</p>
    <label><input type="checkbox" name="flags" value="x" required>기능 X</label>
    <label><input type="checkbox" name="flags" value="y" checked>기능 Y</label>
    <label><input type="checkbox" name="save">저장</label>
    <select name="one" multiple><option selected>하나</option></select>
    <select name="many" multiple><option>가</option><option selected>나</option></select>
  </form>`)
  expect(form.items).toMatchObject([
    { kind: "description", text: "구성 & 범위" },
    { kind: "description", text: "저장소" },
    {
      kind: "radio",
      name: "store",
      required: true,
      multiple: false,
      options: [
        { label: "로컬", value: "a", selected: true },
        { label: "원격", value: "b", selected: false },
      ],
    },
    { kind: "description", text: "활성화할 기능" },
    {
      kind: "checkbox",
      name: "flags",
      multiple: true,
      options: [{ label: "기능 X" }, { selected: true }],
    },
    { kind: "checkbox", name: "save", multiple: true, options: [{ label: "저장", value: "on" }] },
    { kind: "select", name: "one", multiple: true },
    {
      kind: "select",
      name: "many",
      multiple: true,
      options: [{ selected: false }, { selected: true }],
    },
  ])
  const answer = { store: "b", flags: ["y"] }
  expect(validAnswer(form, answer)).toBe(true)
  expect(validAnswer(form, { ...answer, save: "on", one: "하나", many: ["나", "가"] })).toBe(true)
  for (const invalid of [
    { store: ["a"] },
    { store: "other" },
    { flags: [] },
    { flags: ["x", "x"] },
    { flags: ["x", "other"] },
    { flags: "y" },
    { save: true },
    { save: ["on"] },
    { one: ["하나"] },
    { many: "가" },
  ])
    expect(validAnswer(form, { ...answer, ...invalid })).toBe(false)
})

test("R05-AC3 숫자·날짜 범위와 문자열 길이·종류를 실제 제출 데이터에 적용한다", () => {
  const form = parseQuestion(`<form>
    <label for="budget">예산</label><input id="budget" name="cost" type="number" min="-0.5" max="5" value="0" required>
    <label>날짜<input name="day" type="date" min="2024-02-01" max="2024-02-29"></label>
    <input name="contact" type="email">
    <input name="website" type="url" placeholder="https://example.org">
    <label>메모<textarea name="note" rows="3" minlength="2" maxlength="6" required>
첫줄
둘째</textarea></label>
  </form>`)
  expect(form.items).toMatchObject([
    { kind: "number", name: "cost", label: "예산", min: -0.5, max: 5, value: 0 },
    { kind: "date", min: "2024-02-01", max: "2024-02-29" },
    { kind: "email" },
    { kind: "url", placeholder: "https://example.org" },
    { kind: "textarea", value: "첫줄\n둘째", rows: 3, minLength: 2, maxLength: 6 },
  ])
  const answer = {
    cost: -0.25,
    note: "한글",
    day: "2024-02-29",
    contact: "a@example.org",
    website: "https://example.org",
  }
  expect(validAnswer(form, answer)).toBe(true)
  expect(validAnswer(form, { cost: 0, note: "가\n나" })).toBe(true)
  for (const invalid of [
    { cost: "-0.25" },
    { cost: Number.NaN },
    { cost: Infinity },
    { cost: 5.1 },
    { cost: -1 },
    { note: "가" },
    { note: "1234567" },
    { note: "   " },
    { day: "2024-02-30" },
    { day: "2024-01-31" },
    { day: "2024-03-01" },
    { contact: "a@" },
    { website: "example" },
    { website: "javascript:example" },
    { website: "https://name@example.org" },
  ])
    expect(validAnswer(form, { ...answer, ...invalid })).toBe(false)
})

test("R05-AC4 숨은 입력·기만 표시·잘못 닫힌 폼·과대 요청은 원문을 내보내지 않는다", () => {
  const rejected = [
    `<input name="__proto__">`,
    `<input name="constructor">`,
    `<input name="prototype">`,
    `<input name="toString">`,
    `<input name="one.two">`,
    `<input name="x" name="y">`,
    `<input name="x"><input name="x">`,
    `<input name="X"><input name="ｘ">`,
    `<label>A<input name="x"></label><label>Ａ<input name="y"></label>`,
    `<label><input name="x"><input name="y"></label>`,
    `<label for="a">첫째</label><input name="x" id="b">`,
    `<input name="x" id="a"><input name="y" id="a">`,
    `<label for="a">첫째</label><input name="x" id="a"><label for="a">둘째</label>`,
    `<input name="x" type="checkbox"><input name="x" type="radio">`,
    `<input name="x" type="radio" value="a"><input name="x" type="radio" value="&#97;">`,
    `<fieldset><input name="x" type="checkbox" value="a"></fieldset><input name="x" type="checkbox" value="b">`,
    `<select name="x"><option selected>a</option><option selected>b</option></select>`,
    `<select name="x"><option value="a">예</option><option value="b">예&#x200b;</option></select>`,
    `<select name="x"><option value="a">예</option><option value="b">예</option></select>`,
    `<input name="x" type="radio" value="a" checked><input name="x" type="radio" value="b" checked>`,
    `<input name="x" type="number" min="3" max="1">`,
    `<input name="x" type="number" min="0xF">`,
    `<input name="x" type="number" min="2" value="1">`,
    `<input name="x" type="date" value="2023-02-29">`,
    `<input name="x" minlength="5" maxlength="4">`,
    `<input name="x" maxlength="1" value="abc">`,
    `<input name="x" type="hidden">`,
    `<input name="x" type="file">`,
    `<input name="x" type="password">`,
    `<input name="x" pattern="(a+)+">`,
    `<input name="x" onclick="alert()">`,
    `<input name="x" disabled>`,
    `<input name="x" required="false">`,
    `<input name="x" form="outside">`,
    `<select name="x"><input name="z"><option>a</option></select>`,
    `<textarea name="x"><input name="y"></textarea>`,
    `<input name="x"><img src="https://example.org">`,
    `<input name="x"><script>1</script>`,
    `<input name="x"><a href="https://example.org">링크</a>`,
    `<input name="x"><style></style>`,
    `<input name="x"><!-- hidden -->`,
    `<input name="x"><booldeck></booldeck>`,
    `<form><input name="x"></form>`,
    `<input name="x"></form><form><input name="y">`,
    `<label>이름<input name="x">`,
    `<input name="x"></div>`,
    `<input name="x"><p>미종료`,
    `<input name="x"><p>&lt;img src=x&gt;</p>`,
    `<input name="x" value="jav&#97;script:example">`,
    `<p>API &#75;ey</p><input name="x">`,
    `<input name="access_token">`,
    `<input name="credentials">`,
    `<label>비밀 번호<input name="x"></label>`,
    `<input name="x" placeholder="암호">`,
    `<p>일반&#x202e; 안내</p><input name="x">`,
    `<input name="x" value="&#x00;">`,
    `<input name="x" value="${"가".repeat(4097)}">`,
    `${"<fieldset>".repeat(15)}<input name="x">${"</fieldset>".repeat(15)}`,
    Array.from({ length: 33 }, (_, i) => `<input name="f${i}">`).join(""),
  ]
  for (const html of [
    ...rejected.map((body) => `<form>${body}</form>`),
    `<input name="x"><form><input name="y"></form>`,
    `<form action="https://example.org"><input name="x"></form>`,
    `<form><input name="x"></form></form>`,
    `<form><input name="x">${" ".repeat(65536)}</form>`,
  ])
    expect(() => parseQuestion(html), html.slice(0, 120)).toThrow(new DesktopError("unsupported"))

  const form = parseQuestion(`<form><input name="x"></form>`)
  expect(question.safeParse({ items: [{ ...form.items[0], html: "hidden" }] }).success).toBe(false)
  expect(question.safeParse({ items: [...form.items, ...form.items] }).success).toBe(false)
})

test("R05-AC4 상속값·숨은 속성·초과 길이·허용하지 않은 값을 답변으로 넘기지 않는다", () => {
  const form = parseQuestion(`<form>
    <input name="x">
    <input name="y" type="checkbox" value="a"><input name="y" type="checkbox" value="b">
  </form>`)
  expect(validAnswer(form, {})).toBe(true)
  expect(validAnswer(form, { x: "한글", y: ["b"] })).toBe(true)
  for (const data of [
    null,
    [],
    new Map(),
    Object.create({ x: "가" }),
    { ["__proto__"]: "가" },
    Object.defineProperty({}, "x", { value: "숨김" }),
    { x: undefined },
    { x: "\u001b" },
    { x: "다음\n줄" },
    { x: "가".repeat(4097) },
    { x: "data:text/html,example" },
    { y: Object.assign(["a"], { extra: 1 }) },
    { y: new Array(1) },
    { y: [{}] },
  ])
    expect(validAnswer(form, data)).toBe(false)
  const names = ["a", "b", "c", "d", "e"]
  const several = parseQuestion(
    `<form>${names.map((name) => `<textarea name="${name}"></textarea>`).join("")}</form>`,
  )
  expect(
    validAnswer(several, Object.fromEntries(names.map((name) => [name, "가".repeat(4096)]))),
  ).toBe(false)
})

test("R05-AC3 실측된 숫자 입력의 명시적인 간격을 최소값에서부터 검사한다", () => {
  const form = parseQuestion(`<form>
    <input type="number" name="n" min="1" max="3" step="0.5" required>
    <input type="number" name="m" min="0.1" step="0.2">
  </form>`)
  expect(validAnswer(form, { n: 2.5, m: 0.3 })).toBe(true)
  expect(validAnswer(form, { n: 2.4 })).toBe(false)
  expect(validAnswer(form, { n: 1, m: 0.2 })).toBe(false)
  const decimal = parseQuestion('<form><input type="number" name="n" min="1" step="0.1"></form>')
  expect(validAnswer(decimal, { n: 1.1 })).toBe(true)
  expect(validAnswer(decimal, { n: 1.1001 })).toBe(false)
  expect(() => parseQuestion('<form><input type="number" name="n" step="0"></form>')).toThrow(
    "unsupported",
  )
})

test("R05-AC3 폼 안의 설명과 인라인 강조는 순서대로 텍스트로만 남긴다", () => {
  const form = parseQuestion(`<form>
    적용할 <strong>모드</strong>를 고르세요.
    <label><input type="radio" name="mode" value="a"><b>빠르게</b> &amp; 간단히</label><br>
    <input type="radio" name="mode" id="b" value="b"><label for="b">안전하게</label>
    <p><code>메모</code>는 선택입니다.</p>
    <textarea name="note"></textarea>
  </form>`)
  expect(form.items).toMatchObject([
    { kind: "description", text: "적용할 모드를 고르세요." },
    { kind: "radio", options: [{ label: "빠르게 & 간단히" }, { label: "안전하게" }] },
    { kind: "description", text: "메모는 선택입니다." },
    { kind: "textarea" },
  ])
  for (const bad of [
    "<b hidden>이름</b>",
    "<strong><input name=y></strong>",
    "<b>API</b> key",
    "<span style='display:none'>숨김</span>",
    "<code>java</code>script:example",
  ])
    expect(() => parseQuestion(`<form>${bad}<input name=x></form>`)).toThrow("unsupported")
})
