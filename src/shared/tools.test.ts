import { expect, test } from "vitest"
import { chatApi } from "./chat"
import { sessionApi } from "./session"
import { toolAnswer, tools } from "./tools"

const id = crypto.randomUUID()
const empty = { mode: "plan", calls: [], todos: [], remembered: false }
test("R05-AC3·4 실행용 HTML·명령과 기한 없는 전체 세션 승인을 UI로 전달하지 않는다", () => {
  const question = {
    kind: "question",
    id,
    question: {
      items: [{ kind: "text", label: "제목", name: "title", value: "", required: true }],
    },
  }
  const data = (item: object) => tools.safeParse({ ...empty, requests: [item] }).success
  expect(data(question)).toBe(true)
  expect(data({ ...question, html: "<script>private()</script>" })).toBe(false)
  expect(data({ ...question, question: { items: [{ kind: "file", name: "data" }] } })).toBe(false)
  expect(toolAnswer.safeParse("Approve for this session").success).toBe(false)
  expect(toolAnswer.safeParse({ title: "대답", files: [{}] }).success).toBe(false)
  expect(toolAnswer.safeParse({ title: "한글" }).success).toBe(true)
})

test("R05-AC5 이전 권한에 임의 도구·변경할 본문이나 임의 세션을 섞어 전달할 수 없다", () => {
  const s = { projectId: id, workspaceId: id, sessionId: id, generation: id }
  const input = {
    ...s,
    mode: "always-ask",
    model: { provider: "vllm", id: "alpha" },
    id,
    planRevision: 1,
    revision: 2,
  }
  const valid = (input: unknown) =>
    chatApi.implement.request.safeParse({ requestId: id, input }).success
  expect(valid(input)).toBe(true)
  expect(valid({ ...input, body: "다른 구현" })).toBe(false)
  expect(valid({ ...input, generation: undefined })).toBe(false)
  expect(valid({ ...input, tools: ["shell"] })).toBe(false)
  expect(
    sessionApi.tools.request.safeParse({ requestId: id, input: { ...s, mode: "shell" } }).success,
  ).toBe(false)
})
