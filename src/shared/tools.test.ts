import { expect, test } from "vitest"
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
