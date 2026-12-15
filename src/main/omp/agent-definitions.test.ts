import { createHash } from "node:crypto"
import { expect, test } from "vitest"
import { agentDefinitionBodyApi, compareAgentDefinitionApi } from "../../shared/agent-definitions"
import {
  agentDefinitionBody,
  compareAgentDefinition,
  inspectAgentDefinition,
  previewAgentDefinition,
} from "./agent-definitions"

const project = { scope: "project", id: "zzz.md" } as const
const user = { scope: "user", id: "other.md" } as const
const source = "---\nname: drylab\ndescription: 요약\ntools: []\n---\n비공개 본문\n"
const bytes = Buffer.from(source)
const requestId = "00000000-0000-4000-8000-000000000001"
const id = "00000000-0000-4000-8000-000000000002"
const local = { ...project, bytes }
const global = { ...user, bytes: Buffer.from(source.replace("요약", "사용자 설명")) }

test("R06-AC5 파일명이 달라도 이름으로 가려짐을 구별하고 경로·본문·실효 권한을 요약하지 않는다", () => {
  const files = [global, local]
  expect(inspectAgentDefinition(files, project)).toEqual({
    status: "shadows",
    scope: "project",
    name: "drylab",
    description: "요약",
    declaresEmptyTools: true,
  })
  expect(inspectAgentDefinition(files, user)).toEqual({
    status: "shadowed",
    scope: "user",
    name: "drylab",
    description: "사용자 설명",
    declaresEmptyTools: true,
  })
  expect(inspectAgentDefinition([local], user)).toEqual({ status: "missing", scope: "user" })
})

test("R06-AC5 같은 폴더나 다른 범위에서 대소문자만 다른 이름은 가림·변경 근거가 아니다", () => {
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  for (const scope of ["project", "user"] as const) {
    const other = { scope, id: "aaa.md", bytes: Buffer.from(source.replace("drylab", "Drylab")) }
    const files = [other, local]
    expect(inspectAgentDefinition(files, project).status).toBe("uncertain")
    expect(inspectAgentDefinition(files, other).status).toBe("uncertain")
    expect(previewAgentDefinition(files, { ...project, kind: "delete", sha256 })).toBeUndefined()
    expect(
      previewAgentDefinition([other], { ...project, kind: "create", sha256: null, bytes }),
    ).toBeUndefined()
  }
})

test("R06-AC5 설명이 빠진 프로젝트 문서는 대체 가능, 동명 문서는 순서와 무관하게 미확정이다", () => {
  const broken = { ...project, bytes: Buffer.from(source.replace("description: 요약\n", "")) }
  expect(inspectAgentDefinition([global, broken], project)).toEqual({
    scope: "project",
    status: "malformed",
    fallbackPossible: true,
  })
  expect(inspectAgentDefinition([global, broken], user).status).toBe("uncertain")

  const first = { ...local, id: "aaa.md" }
  for (const files of [
    [global, first, local],
    [local, first, global],
  ]) {
    expect(inspectAgentDefinition(files, project).status).toBe("duplicate")
    expect(inspectAgentDefinition(files, first).status).toBe("duplicate")
    expect(inspectAgentDefinition(files, user).status).toBe("uncertain")
  }
})

test("R06-AC5 잘못된 이름·손상 문서와 지원하지 않는 선언을 구분하고 내용을 유출하지 않는다", () => {
  for (const invalid of [
    Buffer.from([0xff]),
    Buffer.from("본문만"),
    Buffer.from(source.replace("description: 요약", "description: '   '")),
    Buffer.from(source.replace("tools: []", "tools: [")),
    ...["main", "sub", "../other", "''"].map((name) => Buffer.from(source.replace("drylab", name))),
  ]) {
    expect(inspectAgentDefinition([{ ...project, bytes: invalid }], project)).toEqual({
      scope: "project",
      status: "malformed",
      fallbackPossible: true,
    })
  }
  for (const extra of [
    "name: other",
    "tools: []\ntools: []",
    "model: !!str fixture",
    "model: &model fixture",
    "model: &model fixture\nthinkingLevel: *model",
    "%YAML 1.1",
    "spawns: [child]",
    "output: { type: string }",
    "extends: private",
    "other: unknown",
    "tools: [[read]]",
    "tools: '[]'",
  ]) {
    const file = { ...project, bytes: Buffer.from(source.replace("tools: []", extra)) }
    expect(inspectAgentDefinition([file], project), extra).toEqual({
      scope: "project",
      status: "unsupported",
    })
    expect(inspectAgentDefinition([file, global], user).status).toBe("uncertain")
  }
})

test("R06-AC5 도구 목록이 명시적인 빈 배열일 때만 빈 선언으로 표시한다", () => {
  for (const tools of ["", "tools:", "tools: null", "tools: [read]", "tools: []"]) {
    const file = { ...project, bytes: Buffer.from(source.replace("tools: []", tools)) }
    expect(inspectAgentDefinition([file], project)).toEqual({
      status: "listed",
      scope: "project",
      name: "drylab",
      description: "요약",
      declaresEmptyTools: tools === "tools: []",
    })
    const sha256 = createHash("sha256").update(file.bytes).digest("hex")
    const data = agentDefinitionBody([file], { ...project, sha256 })
    expect(data).toEqual({
      body: "비공개 본문\n",
      editableBody: tools === "tools: []",
      editableDescription: tools === "tools: []",
    })
    const response = { requestId, ok: true, data }
    expect(agentDefinitionBodyApi.response.safeParse(response).success).toBe(true)
    expect(
      agentDefinitionBodyApi.response.safeParse({ ...response, data: { ...data, sha256 } }).success,
    ).toBe(false)
  }
})

test("R06-AC5 범위·원본 ID·바이트 해시가 모두 맞을 때만 정확한 본문을 보여 준다", () => {
  const claim = { ...project, sha256: createHash("sha256").update(bytes).digest("hex") }
  expect(agentDefinitionBody([global, local], claim)).toEqual({
    body: "비공개 본문\n",
    editableBody: true,
    editableDescription: true,
  })
  expect(agentDefinitionBody([local], { ...claim, scope: "user" })).toBeUndefined()
  expect(agentDefinitionBody([local], { ...claim, id: "aaa.md" })).toBeUndefined()
  const stale = { ...project, bytes: Buffer.from(`${source}\n`) }
  expect(agentDefinitionBody([stale], claim)).toBeUndefined()
  expect(agentDefinitionBody([local, stale], claim)).toBeUndefined()
})

test("R06-AC5 같은 범위의 동명 정의나 불확실한 출처가 있으면 본문을 반환하지 않는다", () => {
  const claim = { ...project, sha256: createHash("sha256").update(bytes).digest("hex") }
  const peer = { ...local, id: "a.md" }
  expect(agentDefinitionBody([local, peer], claim)).toBeUndefined()
  expect(agentDefinitionBody([local, { ...peer, bytes: Buffer.from("?") }], claim)).toBeUndefined()
})

test("R06-AC5 비교 요청은 ID와 한 줄 설명 또는 LF 본문만 받는다", () => {
  const accepts = (input: unknown) =>
    compareAgentDefinitionApi.request.safeParse({ requestId, input }).success
  const limit = "a".repeat(1048576)
  expect(accepts({ id, body: "" })).toBe(true)
  expect(accepts({ id, description: limit, body: "첫\n\t끝" })).toBe(true)
  expect(accepts({ id, body: limit })).toBe(true)
  expect(accepts({ id })).toBe(false)
  expect(accepts({ id: "bad", body: "a" })).toBe(false)
  for (const key of ["name", "scope", "sha256", "path", "sessionId", "kind", "opened"]) {
    expect(accepts({ id, body: "a", [key]: "x" })).toBe(false)
  }
  for (const description of ["", " ", "a\tb", "a\nb"]) {
    expect(accepts({ id, description })).toBe(false)
  }
  for (const value of [
    `${limit}a`,
    "a\r\n",
    "a\r",
    "a\0",
    "a\uD800",
    "a\u2028",
    "a\u2029",
    "a\u200B",
    "a\u202E",
    "a\uFEFF",
    "a\uFE0F",
    "a\uE000",
  ]) {
    expect(accepts({ id, description: value })).toBe(false)
    expect(accepts({ id, body: value })).toBe(false)
  }
})
function fixture(text: string) {
  const bytes = Buffer.from(text)
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  return { files: [{ ...project, bytes }], claim: { ...project, sha256 } }
}

test("R06-AC5 혼합·단독 CR 또는 숨은 문자가 있는 본문은 원문 그대로 읽기만 허용한다", () => {
  for (const body of ["a\r\nb\n", "a\rb", "a\u2028b", "a\uFE0F", "a\u202E"]) {
    const { files, claim } = fixture(source.replace("비공개 본문\n", body))
    expect(agentDefinitionBody(files, claim)).toEqual({
      body,
      editableBody: false,
      editableDescription: true,
    })
    const replace = { ...claim, kind: "replace" } as const
    expect(previewAgentDefinition(files, { ...replace, body: "수정" })).toBeUndefined()
    expect(compareAgentDefinition(files, { ...claim, body: "수정" })).toBeUndefined()
    expect(compareAgentDefinition(files, { ...claim, description: "변경" })).toStrictEqual({
      description: { removed: "요약", added: '"변경"' },
    })
    expect(
      previewAgentDefinition(files, { ...replace, description: "변경" })?.after?.bytes,
    ).toEqual(Buffer.from(source.replace("비공개 본문\n", body).replace("요약", '"변경"')))
  }
  const mixed = fixture(`${source.replaceAll("\n", "\r\n")}마지막\n`)
  expect(agentDefinitionBody(mixed.files, mixed.claim)?.editableBody).toBe(false)
})

test("R06-AC5 BOM·CRLF 원본의 같은 줄은 노출하지 않고 LF 제안의 줄 끝만 복원한다", () => {
  const body = "첫 줄\r\n둘째\t줄\r\n끝 줄\r\n"
  const original = source.replace("비공개 본문\n", "").replaceAll("\n", "\r\n")
  const { files, claim } = fixture(`\uFEFF${original}${body}`)
  expect(agentDefinitionBody(files, claim)).toEqual({
    body,
    editableDescription: true,
    editableBody: true,
  })
  expect(
    compareAgentDefinition(files, { ...claim, body: "첫 줄\n둘째\t줄\n끝 줄\n" }),
  ).toBeUndefined()
  expect(compareAgentDefinition(files, { ...claim, body: "첫 줄\n바뀐 줄\n끝 줄" })).toStrictEqual({
    body: { startLine: 7, removed: "둘째\t줄\r\n", added: "바뀐 줄\r\n" },
  })
  for (const invalid of ["제안\r\n", "제안\u200B", "제안\u2029", "제안\uD800"]) {
    expect(compareAgentDefinition(files, { ...claim, body: invalid })).toBeUndefined()
    expect(compareAgentDefinition(files, { ...claim, description: invalid })).toBeUndefined()
  }
})
test("R06-AC5 여러 줄 스칼라와 표시할 수 없는 값은 한 줄 설명으로 교체하지 않는다", () => {
  for (const scalar of ["'줄\n  바꿈'", "'줄\u2028바꿈'", '"줄\\u2029바꿈"']) {
    const { files, claim } = fixture(source.replace("요약", scalar))
    expect(agentDefinitionBody(files, claim)?.editableDescription).not.toBe(true)
    expect(
      previewAgentDefinition(files, { ...claim, kind: "replace", description: "새 설명" }),
    ).toBeUndefined()
  }
})
test("R06-AC5 본문 비교는 공통 앞뒤 줄을 빼고 파일 기준 행 번호와 온전한 줄만 표시한다", () => {
  for (const [before, body, startLine, removed, added] of [
    ["a\n", "a\na\n", 7, "", "a\n"],
    ["a\na\n", "a\n", 7, "a\n", ""],
    ["first\ntail\n", "first!\ntail\n", 6, "first\n", "first!\n"],
    ["a\nbc\ntail", "a\nxc\ntail", 7, "bc\n", "xc\n"],
    ["a\ntail", "a\ninserted\ntail", 7, "", "inserted\n"],
    ["a\nold", "a\nnew\n", 7, "old", "new"],
    ["", "추가", 6, "", "추가\n"],
  ] as const) {
    const { files, claim } = fixture(source.replace("비공개 본문\n", before))
    expect(compareAgentDefinition(files, { ...claim, description: "요약", body })).toStrictEqual({
      body: { startLine, removed, added },
    })
  }
  const { files, claim } = fixture(source.replace("\n비공개 본문\n", ""))
  expect(compareAgentDefinition(files, { ...claim, body: "추가" })).toStrictEqual({
    body: { startLine: 6, removed: "", added: "추가" },
  })
})
test("R06-AC5 마지막 개행을 맞춘 뒤 본문이 그대로면 해당 필드를 반환하지 않는다", () => {
  for (const original of [source, source.replace("비공개 본문\n", "")]) {
    const { files, claim } = fixture(original)
    const body = original === source ? "비공개 본문" : ""
    expect(compareAgentDefinition(files, { ...claim, body })).toBeUndefined()
    expect(compareAgentDefinition(files, { ...claim, body, description: "변경" })).toStrictEqual({
      description: { removed: "요약", added: '"변경"' },
    })
  }
  const { files, claim } = fixture(source)
  expect(compareAgentDefinition(files, { ...claim, body: "" })).toStrictEqual({
    body: { startLine: 6, removed: "비공개 본문\n", added: "" },
  })
})
test("R06-AC5 비교는 원본이 일치하는 교체 외의 키나 동명·불확실한 출처를 허용하지 않는다", () => {
  const { files, claim } = fixture(source)
  const proposal = { ...claim, description: "변경" }
  for (const extra of [{ kind: "delete" }, { kind: "create", bytes }, { name: "other" }]) {
    expect(compareAgentDefinition(files, { ...proposal, ...extra })).toBeUndefined()
  }
  expect(compareAgentDefinition(files, { ...proposal, sha256: "stale" })).toBeUndefined()
  expect(compareAgentDefinition(files, { ...proposal, scope: "user" })).toBeUndefined()
  expect(compareAgentDefinition(files, { ...proposal, id: "missing" })).toBeUndefined()
  const peer = { ...local, id: "second.md" }
  expect(compareAgentDefinition([...files, peer], proposal)).toBeUndefined()
  expect(
    compareAgentDefinition([...files, { ...peer, bytes: Buffer.from("?") }], proposal),
  ).toBeUndefined()
  for (const tools of ["", "tools: null", "tools: [read]"]) {
    const blocked = fixture(source.replace("tools: []", tools))
    expect(
      compareAgentDefinition(blocked.files, { ...blocked.claim, body: "새 글" }),
    ).toBeUndefined()
  }
})
test("R06-AC5 제안은 교체 후 파일의 UTF-8 1 MiB 경계를 지킨다", () => {
  const header = source.replace("비공개 본문\n", "")
  const { files, claim } = fixture(source)
  const body = `큰${"a".repeat(1048576 - Buffer.byteLength(`${header}큰\n`))}`
  expect(compareAgentDefinition(files, { ...claim, body })?.body?.added).toBe(`${body}\n`)
  expect(compareAgentDefinition(files, { ...claim, body: `${body}a` })).toBeUndefined()
})

test("R06-AC5 비교 응답에는 한 개 이상의 필드와 해당 값 차이만 허용한다", () => {
  const accepts = (data: unknown) =>
    compareAgentDefinitionApi.response.safeParse({ requestId, ok: true, data }).success
  const description = { removed: "기존", added: "변경" }
  const body = { startLine: 1, removed: "", added: "a".repeat(1048576) }
  expect(accepts({ description })).toBe(true)
  expect(accepts({ body })).toBe(true)
  expect(accepts({})).toBe(false)
  expect(accepts({ body, before: "원본" })).toBe(false)
  expect(accepts({ body: { ...body, after: "전체" } })).toBe(false)
  expect(accepts({ description: { ...description, sha256: "비공개" } })).toBe(false)
  expect(accepts({ body: { ...body, startLine: 0 } })).toBe(false)
  expect(accepts({ body: { ...body, added: `${body.added}a` } })).toBe(false)
  expect(accepts({ description: { ...description, removed: `${body.added}a` } })).toBe(false)
})
test("R06-AC5 생성·삭제 차이는 대상과 부재·원본 바이트·해시를 묶고 다른 범위를 보존한다", () => {
  const candidate = Buffer.from(`\uFEFF${source.replaceAll("\n", "\r\n")}`)
  const sha256 = createHash("sha256").update(candidate).digest("hex")
  const create = { ...project, kind: "create", sha256: null, bytes: candidate } as const
  const remove = { ...project, kind: "delete", sha256 } as const
  const files = [{ ...project, bytes: candidate }, global]
  const snapshot = { bytes: candidate, sha256 }
  expect(previewAgentDefinition([global], create)).toEqual({
    ...project,
    status: "shadows",
    before: null,
    after: snapshot,
  })
  expect(previewAgentDefinition(files, remove)).toEqual({
    ...project,
    status: "shadows",
    before: snapshot,
    after: null,
  })
  expect(previewAgentDefinition(files, create)).toBeUndefined()
  expect(previewAgentDefinition([global], remove)).toBeUndefined()
  expect(previewAgentDefinition([local], remove)).toBeUndefined()
  expect(previewAgentDefinition(files, { ...remove, scope: "user" })).toBeUndefined()
  expect(previewAgentDefinition(files, { ...remove, id: "aaa.md" })).toBeUndefined()
  expect(previewAgentDefinition([local], { ...create, id: "aaa.md" })).toBeUndefined()
  expect(global.bytes.toString()).toBe(source.replace("요약", "사용자 설명"))
})

test("R06-AC5 교체는 설명과 본문만 바꾸고 BOM·주석·다른 값·CRLF와 마지막 개행을 보존한다", () => {
  const original = [
    "\uFEFF---",
    "name: drylab # 원래 이름",
    "# 요약",
    "description: '요약'  # 요약",
    "model: fixture/alpha",
    "thinkingLevel: off",
    "mcp: none",
    "memory: false",
    "tools: []",
    "---",
    "비공개 본문",
  ].join("\r\n")
  for (const ending of ["", "\r\n"]) {
    const input = Buffer.from(original + ending)
    const file = { ...project, bytes: input }
    const sha256 = createHash("sha256").update(input).digest("hex")
    const replace = { ...project, kind: "replace", sha256 } as const
    const description = "변경: #설명"
    const body = "수정\n---\n끝"
    const updated = original.replace("'요약'", '"변경: #설명"')
    const expected = Buffer.from(updated.replace("비공개 본문", "수정\r\n---\r\n끝") + ending)
    expect(previewAgentDefinition([file], { ...replace, description, body })).toEqual({
      ...project,
      status: "listed",
      before: { bytes: input, sha256 },
      after: { bytes: expected, sha256: createHash("sha256").update(expected).digest("hex") },
    })
    expect(previewAgentDefinition([file], { ...replace, description })?.after?.bytes).toEqual(
      Buffer.from(updated + ending),
    )
    expect(previewAgentDefinition([file], { ...replace, body: "한 줄\n" })?.after?.bytes).toEqual(
      Buffer.from(original.replace("비공개 본문", "한 줄") + ending),
    )
    const diff = compareAgentDefinition([file], { ...project, sha256, description, body })
    expect(diff).toStrictEqual({
      description: { removed: "'요약'", added: '"변경: #설명"' },
      body: { startLine: 11, removed: `비공개 본문${ending}`, added: `수정\r\n---\r\n끝${ending}` },
    })
    expect(
      compareAgentDefinitionApi.response.safeParse({ requestId, ok: true, data: diff }).success,
    ).toBe(true)
    expect(input.toString()).toBe(original + ending)
  }
})

test("R06-AC5 재검증에 실패하거나 동명·미지원 원본·기본 도구·낡은 해시이면 후보를 내지 않는다", () => {
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const replace = { ...project, kind: "replace", sha256, description: "변경" } as const
  expect(previewAgentDefinition([local], { ...replace, description: " " })).toBeUndefined()
  expect(
    previewAgentDefinition([local], { ...replace, description: "설명\ntools: [read]" }),
  ).toBeUndefined()
  expect(previewAgentDefinition([local], { ...replace, body: "\0" })).toBeUndefined()
  expect(previewAgentDefinition([local], { ...replace, sha256: "stale" })).toBeUndefined()
  expect(previewAgentDefinition([local, { ...local, id: "aaa.md" }], replace)).toBeUndefined()
  expect(
    previewAgentDefinition([local, { ...user, bytes: Buffer.from("---") }], replace),
  ).toBeUndefined()
  for (const value of ["", "tools: null", "tools: [read]", "tools: []\nspawns: [child]"]) {
    const input = Buffer.from(source.replace("tools: []", value))
    const claim = { ...project, sha256: createHash("sha256").update(input).digest("hex") }
    const files = [{ ...project, bytes: input }]
    expect(
      previewAgentDefinition([], { ...project, kind: "create", sha256: null, bytes: input }),
    ).toBeUndefined()
    expect(previewAgentDefinition(files, { ...replace, ...claim })).toBeUndefined()
    expect(previewAgentDefinition(files, { ...claim, kind: "delete" })).toBeUndefined()
    expect(input.toString()).toBe(source.replace("tools: []", value))
  }
})
