import { expect, test } from "vitest"
import { commitTree, headRef, tip } from "./head"

const branch = "refs/heads/topic/한글"
const sha1 = "022d5a4eea4c9c2806c8ec680e0af777744f6fb7"
const sha256 = "61a469db1855991297f9c54d8c11c4cf247077a4d9fcb00e2055389938dd0487"
const unsupported = expect.objectContaining({ code: "unsupported", message: "unsupported" })

test("R09-AC1 연결 Worktree의 HEAD에서 정확한 로컬 브랜치 이름을 보존한다", () => {
  expect(headRef(Buffer.from(`ref: ${branch}\n`), "sha1")).toEqual({ ref: branch })
})

test("R09-AC1 분리된 HEAD는 저장소 형식과 일치하는 완전한 OID 한 줄이어야 한다", () => {
  expect(headRef(Buffer.from(`${sha1}\n`), "sha1")).toEqual({ oid: sha1 })
  expect(headRef(Buffer.from(`${sha256}\n`), "sha256")).toEqual({ oid: sha256 })
  for (const line of [
    sha256,
    sha1.slice(1),
    "0".repeat(40),
    sha1.toUpperCase(),
    `${sha1}\n`,
    `${sha1}\0`,
  ]) {
    expect(() => headRef(Buffer.from(`${line}\n`), "sha1")).toThrow(unsupported)
  }
  expect(() => headRef(Buffer.from(sha1), "sha1")).toThrow(unsupported)
})

test("R09-AC1 다른 네임스페이스와 경로 탈출·윈도 별칭을 허용하지 않는다", () => {
  for (const ref of [
    "refs/heads/",
    "refs/tags/main",
    "refs/Heads/main",
    "C:/Windows/system.ini",
    ...[
      "/main",
      "x//y",
      "../main",
      ".git/main",
      "feature\\main",
      "aux.txt",
      "COM¹",
      "MAIN~1",
      "m./x",
      "main:ads",
      "a.lock/b",
      "x.LOCK",
      "-x",
      "a..b",
      "a@{b",
      "a b",
      "a?",
      "a[",
      "a|",
      "a\nb",
      "a\0b",
      "x".repeat(256),
      "a/".repeat(2048),
    ].map((name) => `refs/heads/${name}`),
  ]) {
    expect(() => headRef(Buffer.from(`ref: ${ref}\n`), "sha1")).toThrow(unsupported)
  }
  expect(() => headRef(Buffer.from("ref: refs/heads/\xff\n", "latin1"), "sha1")).toThrow(
    unsupported,
  )
})

test("R09-AC1 ref가 없을 때만 첫 커밋 전으로 판정하고 손상된 loose ref를 거절한다", () => {
  expect(tip(branch, undefined, undefined, "sha1")).toBeUndefined()
  expect(tip(branch, Buffer.from(`${sha256}\n`), undefined, "sha256")).toBe(sha256)
  for (const line of [
    "",
    sha1,
    `${sha1}\n\n`,
    `ref: ${branch}\n`,
    `${sha256}\n`,
    `${"0".repeat(40)}\n`,
  ]) {
    expect(() => tip(branch, Buffer.from(line), undefined, "sha1")).toThrow(unsupported)
  }
  expect(() => tip("refs/tags/main", undefined, undefined, "sha1")).toThrow(unsupported)
})

const header = "# pack-refs with: peeled fully-peeled sorted \n"
const other = "decafbeefeca0000decafbeefeca0000decafbee"

test("R09-AC1 packed 브랜치보다 loose를 우선하고 태그와 원격·대체 ref를 따라가지 않는다", () => {
  const tags = `${other} refs/remotes/origin/topic/한글\n${other} refs/replace/${sha1}\n${other} refs/tags/topic/한글\n^${sha1}\n`
  const packed = Buffer.from(`${header}${sha1} ${branch}\n${tags}`)
  expect(tip(branch, undefined, packed, "sha1")).toBe(sha1)
  expect(tip(branch, Buffer.from(`${other}\n`), packed, "sha1")).toBe(other)
  expect(tip(branch, undefined, Buffer.from(header + tags), "sha1")).toBeUndefined()
  expect(tip(branch, undefined, Buffer.from(`${sha256} ${branch}\n`), "sha256")).toBe(sha256)
  expect(() => tip(branch, Buffer.alloc(0), packed, "sha1")).toThrow(unsupported)
})

test("R09-AC1 중복·별칭·정렬 위반·불완전한 packed-refs는 일치하는 항목이 있어도 거부한다", () => {
  const row = `${sha1} ${branch}\n`
  const tag = `${other} refs/tags/v1\n`
  for (const text of [
    row + row,
    row + tag + tag,
    `${other} refs/heads/Topic/한글\n`,
    `${other} refs/Heads/topic/한글\n`,
    `${other} refs/heads/topic\n`,
    `${other} ${branch}/sub\n`,
    header + tag + row,
    "",
    `${row}${sha1} refs/heads/unfinished`,
    `^${other}\n`,
    `${row}^${other}\n`,
    `${tag}^${sha1}\n^${sha1}\n`,
    `${row}${sha256} refs/tags/v1\n`,
    `${row}${other} refs/tags/../v1\n`,
    "# pack-refs with: unknown\n",
    row + header,
    `${row}\n`,
    ` ${row}`,
    row + "x".repeat(4 * 1024 * 1024),
  ]) {
    const packed = Buffer.from(text)
    expect(() => tip(branch, undefined, packed, "sha1")).toThrow(unsupported)
    expect(() => tip(branch, Buffer.from(`${other}\n`), packed, "sha1")).toThrow(unsupported)
  }
})

const tree1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const tree256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"

function commit(tree: string, first = `tree ${tree}\n`) {
  const ident = "A <a@example.invalid> 1700000000 +0000"
  return Buffer.from(
    `${first}author ${ident}\ncommitter ${ident}\n\nhello\xff\ntree ${tree}\n`,
    "latin1",
  )
}

test("R09-AC1 커밋 메시지를 디코딩하지 않고 원문 전체의 Git OID와 첫 트리를 대조한다", () => {
  expect(commitTree(commit(tree1), sha1)).toBe(tree1)
  expect(commitTree(commit(tree256), sha256)).toBe(tree256)
  const changed = commit(tree1)
  changed[changed.indexOf(0xff)] = 0xfe
  expect(() => commitTree(changed, sha1)).toThrow(expect.objectContaining({ code: "conflict" }))
  expect(() => commitTree(commit(tree1), sha1.slice(0, 12))).toThrow(unsupported)
  expect(() => commitTree(Buffer.alloc(1024 * 1024 + 1), sha1)).toThrow(unsupported)
})

test("R09-AC1 해시가 맞아도 트리 헤더가 없거나 중복·손상·잘린 커밋은 거부한다", () => {
  for (const [first, oid] of [
    ["", "3cc3b07ce304714ca8e19561844eda1e25c7aa0a"],
    [`tree ${tree1}\ntree ${tree1}\n`, "91605479979cbee4bd93e7871f1848da302b4683"],
    [`tree ${tree1} \n`, "513cffcab014116e220db22f77ff02cfefd8a255"],
    [`tree ${"0".repeat(40)}\n`, "66bc400173cbf25e8657f4bcc49a16b171af18b3"],
    [`tree \xb4${tree1.slice(1)}\n`, "208f9dc9aab0eb8b8d336fb25c681ec389e51dbc"],
  ] as const) {
    expect(() => commitTree(commit(tree1, first), oid)).toThrow(unsupported)
  }
  expect(() =>
    commitTree(Buffer.from(`tree ${tree1}\n`), "e43fc45fe9861f11199bfc430939749be99df922"),
  ).toThrow(unsupported)
})
