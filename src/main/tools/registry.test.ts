import { expect, test, vi } from "vitest"
import { DesktopError } from "../ipc"
import { checkChat } from "../omp/chat-options"
import { RpcError } from "../omp/rpc"
import { hostInput, Registry } from "./registry"

const path = "글/첫 문장.txt"
const before = "a0".repeat(32)

test("R05-AC2·5·6 도구마다 원문과 허용한 인자만 받고 계획·Todo로 변경을 요청할 수 없다", () => {
  const full = "한".repeat(349525)
  const task = { content: "초안", status: "pending" }
  const phases = [{ name: "구성", tasks: [task] }]
  const goal = "가".repeat(1024)
  const steps = Array<string>(64).fill("나".repeat(2048))
  const change = (text: string | null, hash: string | null = before) => ({
    toolName: "desk_change",
    args: { text, path, before: hash },
  })
  const plan = (goal: string, steps: string[]) => ({ toolName: "desk_plan", args: { goal, steps } })
  for (const input of [
    change("", null),
    change("본문\r\n\t다음"),
    change(`${full}a`),
    change(null),
    plan(goal, steps),
    { toolName: "desk_todo", args: { phases } },
  ])
    expect(hostInput.parse(input)).toEqual(input)

  for (const input of [
    change(null, null),
    change("", before.toUpperCase()),
    change("", before.slice(1)),
    change(`${full}한`),
    change("\ud800"),
    change("내용\u0000"),
    change("내용\u202e"),
    { toolName: "desk_change", args: { text: "", path } },
    { toolName: "desk_change", args: { before, path } },
    { toolName: "desk_read", args: { path, text: "쓰기" } },
    { toolName: "desk_read", args: { path }, approved: true },
    { toolName: "ask", args: { html: "<form></form>" } },
    { toolName: "desk_todo", args: { phases, approved: true } },
    {
      toolName: "desk_todo",
      args: { phases: [{ name: "단계", tasks: [{ ...task, status: "ok" }] }] },
    },
    plan(`${goal}가`, steps),
    plan(" ", steps),
    plan("안\u200b내", steps),
    plan(goal, []),
    plan(goal, [...steps, "추가"]),
    plan(goal, ["가".repeat(2049)]),
    plan(goal, ["\u202e내용"]),
    plan(goal, ["\ud800"]),
    plan(goal, [" "]),
  ])
    expect(hostInput.safeParse(input).success).toBe(false)
})

test("R05-AC2 읽기와 변경은 모호하지 않은 상대 파일만 받는다", () => {
  const longest = `${"a/".repeat(511)}ab`
  for (const toolName of ["desk_read", "desk_change"]) {
    const call = (path: string) => ({
      toolName,
      args: toolName === "desk_read" ? { path } : { path, before, text: "수정" },
    })
    for (const file of [path, longest]) expect(hostInput.parse(call(file))).toEqual(call(file))
    for (const file of [
      "",
      `${longest}c`,
      "/a",
      "a/",
      "a//b",
      "a/./b",
      "../b",
      "C:file",
      "file:///a",
      "a\\b",
      "a:stream",
      "a/CON.txt",
      "a/COM1 .txt",
      "conout$",
      "lpt²",
      "a/b.",
      "a /b",
      "a/?",
      "a/\u202eb",
      "a/\u0000b",
      "a/\ud800",
    ])
      expect(hostInput.safeParse(call(file)).success, file).toBe(false)
  }
})

// 19.6.0 서명본의 공개 내장 도구 정의. 등록 요청에는 포함하지 않는다.
const ask = {
  name: "ask",
  description: `Ask the user to fill in one HTML form; blocks until they submit or cancel.

Ask only for materially different tradeoffs the user must decide.
Default: act using code/config/docs/history and conventions.
Several viable choices: pick conservative/standard, proceed, state choice.

<instruction>
- \`html\`: one <form> of plain semantic HTML, rendered natively in the user's terminal.
  - NEVER <script>, <style>, style=, or buttons (<button>, type="submit"): the UI supplies Submit and Cancel.
- Every control needs a name; the submitted form data arrives as JSON \`{"name": value}\`.
- One-of: \`<input type="radio">\`; many-of: type="checkbox"; long lists: <select>.
  - One question = one \`name\`: every option repeats it with its own \`value\` (\`name="store" value="sqlite"\`, \`name="store" value="redis"\`). A different \`name\` per option makes each option a group of its own and submits two answers; ask refuses a <fieldset> that does that.
- Wrap each control in a <label>; group a question in a <fieldset> with a <legend>, or put it in a <p> right before the group.
- Radio and checkbox groups automatically get an "Other" free-text answer. NEVER add your own "Other" option or a text field for it.
- Preselect your recommendation with checked/selected/value: those values are submitted if the user does not answer in time.
- Context the user needs to decide (findings, tradeoffs, diffs, drafts) goes inside the form: <p>, <ul>, <table>, <pre>.
- Keep forms short: a few questions, 2–5 options each; ask follow-ups in a later call.
- Answer values:
  - radio group or <select> → the chosen value
  - checkbox group (shared name) or <select multiple> → an array
  - lone checkbox or radio group left unchecked → omitted
  - type="number" → a number; text fields → their text
  - automatic "Other" text → the radio's value, or an extra checkbox array entry
- Free input: \`<input type="text|number|date|email|url">\`, <textarea>; placeholder, min/max, pattern, required are hints: broken answers get flagged, never blocked, so answers MAY break them.
- Pictures: \`<img src="…" alt="…">\`, inline <svg> and \`<pre class="mermaid">\` diagrams (one statement per line), as their own blocks.
  - \`src\`: an http(s) URL, a data: URI, or a file path relative to the working directory.
  - Inside a <label> an image shows only its alt.
- Rapid-fire yes/no (triage findings, pick designs): \`<booldeck>\` of \`<card name="…">\`s; the user swipes each card right (yes) or left (no), or skips it, and MAY add a note to any card.
  - Card = its question as text (first <p> or heading) + OPTIONAL picture and context.
  - Answers: \`true\`/\`false\` per card name; skipped cards omitted; notes listed apart, each under its card's verdict.
  - \`<booldeck yes="Fix" no="Ignore">\` relabels both sides.
  - A form with <booldeck> holds only cards: no other controls.
- Example, a choice with context and a number:
\`\`\`html
<form>
  <p>Sessions live in memory and are lost on restart.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file, no new service</label>
    <label><input type="radio" name="store" value="redis"> Redis: shared across instances, needs ops</label>
  </fieldset>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label>
</form>
\`\`\`
- Example, a deck:
\`\`\`html
<form>
  <p>Which findings should I fix?</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one">
      <pre class="mermaid">flowchart LR
  orders --> q1
  orders --> q2</pre>
      <p>N+1 queries in /orders</p>
    </card>
    <card name="stale_badge"><img src="shots/badge.png" alt="Badge after logout"><p>Badge count lags after logout</p></card>
  </booldeck>
</form>
\`\`\`
</instruction>`,
  parameters: {
    type: "object",
    properties: { html: { type: "string", description: "one HTML <form>" } },
    required: ["html"],
    additionalProperties: false,
  },
}

const file = { type: "string", minLength: 1, maxLength: 1024 }
const read = {
  name: "desk_read",
  description: "Read a UTF-8 file and its SHA-256 using a slash-separated project-relative path.",
  parameters: {
    type: "object",
    properties: { path: file },
    required: ["path"],
    additionalProperties: false,
  },
}
const change = {
  name: "desk_change",
  description:
    "Change one project-relative file. Use / separators. Supply its prior SHA-256 (null to create) and full UTF-8 text up to 1 MiB (null to delete).",
  parameters: {
    type: "object",
    properties: {
      path: file,
      before: { type: ["string", "null"], pattern: "^[0-9a-f]{64}$" },
      text: { type: ["string", "null"], maxLength: 1048576 },
    },
    required: ["path", "before", "text"],
    additionalProperties: false,
  },
}
const plan = {
  name: "desk_plan",
  description:
    "Propose a goal and ordered steps for user review. This does not start implementation.",
  parameters: {
    type: "object",
    properties: {
      goal: { type: "string", minLength: 1, maxLength: 1024 },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 64,
        items: { type: "string", minLength: 1, maxLength: 2048 },
      },
    },
    required: ["goal", "steps"],
    additionalProperties: false,
  },
}
const tasks = {
  type: "array",
  maxItems: 64,
  items: {
    type: "object",
    properties: {
      content: { type: "string", maxLength: 1024 },
      status: { type: "string", enum: ["pending", "in_progress", "completed", "abandoned"] },
    },
    required: ["content", "status"],
    additionalProperties: false,
  },
}
const todo = {
  name: "desk_todo",
  description: "Replace the complete Todo list, including all phases and task statuses.",
  parameters: {
    type: "object",
    properties: {
      phases: {
        type: "array",
        maxItems: 32,
        items: {
          type: "object",
          properties: { name: { type: "string", maxLength: 256 }, tasks },
          required: ["name", "tasks"],
          additionalProperties: false,
        },
      },
    },
    required: ["phases"],
    additionalProperties: false,
  },
}

test.each([
  ["plan", plan],
  ["implement", change],
] as const)(
  "R05-AC5 %s에 필요한 전체 호스트만 등록하고 내장 질문도 대조한다",
  async (mode, tool) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ toolNames: ["desk_read", tool.name, "desk_todo"] })
      .mockResolvedValueOnce({ dumpTools: [ask, tool, read, todo], isSettled: true })
    await new Registry({ request }).select(mode, vi.fn())
    expect(request.mock.calls).toEqual([
      [
        "set_host_tools",
        { tools: [read, tool, todo].map((t) => ({ ...t, loadMode: "essential" })) },
      ],
      ["get_state"],
    ])
  },
)

const ack = { toolNames: ["desk_read", "desk_plan", "desk_todo"] }
const current = { dumpTools: [todo, ask, read, plan] }

test("R05-AC5 전송 직전 동일 상태에서 도구 정의와 모델을 동시에 대조한다", async () => {
  const model = { provider: "vllm", id: "alpha" }
  const state = {
    model: { ...model, reasoning: false, api: "openai-completions" },
    thinkingLevels: [],
    goal: null,
    autoCompactionEnabled: false,
    interruptMode: "wait",
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    isSettled: true,
    isStreaming: false,
    isCompacting: false,
    hasPendingAsyncWork: false,
    queuedMessageCount: 0,
    queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
    ...current,
  }
  const request = vi.fn().mockResolvedValue(state)
  const planSession = { request, toolMode: "plan" } as const
  await expect(checkChat(planSession, model, undefined, false)).resolves.toEqual(
    state.queuedMessages,
  )
  expect(request.mock.calls).toEqual([["get_state"]])
  await expect(checkChat({ request }, model, undefined, false)).rejects.toMatchObject({
    code: "unsupported",
  })
  await expect(
    checkChat({ ...planSession, toolMode: "implement" }, model, undefined, false),
  ).rejects.toMatchObject({ code: "unsupported" })
  for (const dumpTools of [
    [],
    [ask, read, { ...plan, parameters: read.parameters }, todo],
    [ask, read, change, todo],
  ]) {
    request.mockResolvedValueOnce({ ...state, dumpTools })
    await expect(checkChat(planSession, model, undefined, false)).rejects.toMatchObject({
      code: "unsupported",
    })
  }
})

test("R05-AC5 등록 응답의 순서·집합·구조가 다르면 조회로 덮지 않는다", async () => {
  for (const reply of [
    undefined,
    {},
    { toolNames: ["desk_plan", "desk_read", "desk_todo"] },
    { toolNames: ["desk_read", "desk_read", "desk_todo"] },
    { ...ack, ignored: true },
  ]) {
    const request = vi.fn().mockResolvedValueOnce(reply).mockResolvedValue(current)
    await expect(new Registry({ request }).select("plan", vi.fn())).rejects.toThrow(
      new DesktopError("unsupported"),
    )
    expect(request).toHaveBeenCalledTimes(1)
  }
})

test("R05-AC5 검증은 조회만 수행하고 이름이 같아도 도구의 정의가 달라지면 차단한다", async () => {
  const request = vi.fn().mockResolvedValue(current)
  const registry = new Registry({ request })
  await registry.verify("plan", vi.fn())
  for (const dumpTools of [
    undefined,
    {},
    [read, plan, todo],
    [ask, read, plan, todo, change],
    [ask, read, change, todo],
    [ask, read, read, todo],
    [ask, read, null, todo],
    [ask, read, { ...plan, hidden: true }, todo],
    [ask, read, { ...plan, description: "Other" }, todo],
    [ask, read, { ...plan, parameters: read.parameters }, todo],
    [{ ...ask, parameters: {} }, read, plan, todo],
    [{ ...ask, description: `X${ask.description.slice(1)}` }, read, plan, todo],
  ]) {
    request.mockResolvedValueOnce({ dumpTools })
    await expect(registry.verify("plan", vi.fn())).rejects.toThrow(new DesktopError("unsupported"))
  }
  expect(request.mock.calls.every(([command]) => command === "get_state")).toBe(true)
})

test.each([0, 1, 2])("R05-AC5 요청 %i회 뒤 세대가 바뀌면 후속 요청과 확정을 막는다", async (at) => {
  const request = vi.fn().mockResolvedValueOnce(ack).mockResolvedValueOnce(current)
  const check = () => {
    if (request.mock.calls.length === at) throw new DesktopError("stale")
  }
  await expect(new Registry({ request }).select("plan", check)).rejects.toThrow(
    new DesktopError("stale"),
  )
  expect(request).toHaveBeenCalledTimes(at)
})

test("R05-AC5 실패한 교체를 재시도하지 않고 조회 실패도 원문 없이 전달한다", async () => {
  const request = vi.fn().mockRejectedValueOnce(new RpcError("busy"))
  const registry = new Registry({ request })
  await expect(registry.select("plan", vi.fn())).rejects.toThrow(new DesktopError("busy"))
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(ack).mockRejectedValueOnce(new Error("내부 진단"))
  await expect(registry.select("plan", vi.fn())).rejects.toThrow(new DesktopError("io"))
  expect(request).toHaveBeenCalledTimes(3)
})
