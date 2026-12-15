import { expect, test, vi } from "vitest"
import type { TodoPhases } from "../../shared/todo"
import { DesktopError } from "../ipc"
import { RpcError } from "../omp/rpc"
import { Registry } from "./registry"
import { implementation } from "./switch"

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

const before: TodoPhases = [{ name: "이전", tasks: [{ content: "초안", status: "completed" }] }]
const after: TodoPhases = [{ name: "승인", tasks: [{ content: "요약", status: "pending" }] }]

async function session() {
  const state = { dumpTools: [] as unknown[], todoPhases: before }
  const effects: unknown[] = []
  const reply = vi.fn((_type: string, data: unknown) => data)
  const request = vi.fn(
    async (type: string, fields?: Record<string, unknown>): Promise<unknown> => {
      if (type === "get_state") return reply(type, state)
      if (type === "set_todos") {
        state.todoPhases = fields?.phases as TodoPhases
        effects.push(state.todoPhases)
        return reply(type, { todoPhases: state.todoPhases })
      }
      if (type === "set_host_tools") {
        const tools = fields?.tools as { name: string; loadMode: string }[]
        state.dumpTools = [ask, ...tools.map(({ loadMode, ...tool }) => tool)]
        const toolNames = tools.map((tool) => tool.name)
        effects.push(toolNames)
        return reply(type, { toolNames })
      }
      throw new Error(type)
    },
  )
  await new Registry({ request }).select("plan", vi.fn())
  request.mockClear()
  effects.length = 0
  return { request, state, effects, reply }
}

const plan = ["desk_read", "desk_plan", "desk_todo"]
const implement = ["desk_read", "desk_change", "desk_todo"]

test("R05-AC5·6 승인한 목록으로 구현 전환 후 전송 실패 시 원래 계획과 목록으로 복구한다", async () => {
  const rpc = await session()
  const old = structuredClone(before)
  const next = structuredClone(after)
  const operation = implementation(rpc, old, next, vi.fn())
  old.length = 0
  next.length = 0
  const rollback = await operation
  expect(rpc.effects).toEqual([after, implement])
  await rollback()
  expect(rpc.effects).toEqual([after, implement, plan, before])
  expect(rpc.state.todoPhases).toEqual(before)
})

test.each([
  ["set_todos", "conflict"],
  ["set_host_tools", "unsupported"],
  ["get_state", "unsupported"],
  ["timeout", "timeout"],
] as const)(
  "R05-AC5·6 실제 적용 후 %s 응답 오류는 재시도 없이 복구하고 원인을 남긴다",
  async (fault, code) => {
    const rpc = await session()
    rpc.reply.mockImplementation((type, data) => {
      if (type === "set_todos" && fault === type && rpc.effects.length === 1)
        return { todoPhases: before }
      if (rpc.effects.length === 2 && fault !== "set_todos") {
        if (type === fault) return {}
        if (fault === "timeout") throw new RpcError("timeout")
      }
      return data
    })
    await expect(implementation(rpc, before, after, vi.fn())).rejects.toThrow(
      new DesktopError(code),
    )
    expect(rpc.effects).toEqual(
      fault === "set_todos" ? [after, before] : [after, implement, plan, before],
    )
    expect(rpc.state.todoPhases).toEqual(before)
  },
)

test("R05-AC5·6 계획과 목록을 대조한 뒤 다른 작업이 먼저 같은 목록을 썼다면 복구하지 않는다", async () => {
  const rpc = await session()
  rpc.reply.mockImplementation((type, data) => {
    if (type === "get_state" && rpc.request.mock.calls.length === 3) rpc.state.todoPhases = after
    return data
  })
  await expect(implementation(rpc, before, after, vi.fn())).rejects.toThrow(
    new DesktopError("conflict"),
  )
  expect(rpc.effects).toEqual([])
  expect(rpc.state.todoPhases).toEqual(after)
})

test.each(["original", "foreign"] as const)(
  "R05-AC5·6 구현 전환 도중 바뀐 목록(%s)은 덮지 않는다",
  async (owner) => {
    const rpc = await session()
    const changed = owner === "original" ? before : []
    rpc.reply.mockImplementation((type, data) => {
      if (type === "set_host_tools" && rpc.effects.length === 2) rpc.state.todoPhases = changed
      return data
    })
    await expect(implementation(rpc, before, after, vi.fn())).rejects.toThrow(
      new DesktopError(owner === "original" ? "conflict" : "disconnected"),
    )
    expect(rpc.effects).toEqual([after, implement, plan])
    expect(rpc.state.todoPhases).toEqual(changed)
  },
)

test("R05-AC5·6 복구 중 다른 목록을 관측하면 이후 같은 값으로 바뀌어도 소유권을 추정하지 않는다", async () => {
  const rpc = await session()
  const rollback = await implementation(rpc, before, after, vi.fn())
  let reads = 0
  rpc.reply.mockImplementation((type, data) => {
    if (type === "get_state" && ++reads === 2) return { ...rpc.state, todoPhases: [] }
    return data
  })
  await expect(rollback()).rejects.toThrow(new DesktopError("disconnected"))
  expect(rpc.effects).toEqual([after, implement, plan])
})

test("R05-AC5·6 세대 확인이 한 번이라도 실패하면 복구를 포함해 더 이상 요청하지 않는다", async () => {
  const sample = await session()
  await implementation(sample, before, after, vi.fn())
  for (let at = 0; at <= sample.request.mock.calls.length; at++) {
    const rpc = await session()
    let expired = false
    const check = () => {
      if (!expired && rpc.request.mock.calls.length === at) {
        expired = true
        throw new DesktopError("stale")
      }
    }
    const sent = sample.request.mock.calls.slice(0, at)
    const written = sent.some(([type]) => type === "set_todos")
    await expect(implementation(rpc, before, after, check)).rejects.toThrow(
      new DesktopError(written ? "disconnected" : "stale"),
    )
    expect(rpc.request.mock.calls).toEqual(sent)
  }
})

test.each(["plan", "todo", "state", "stale", "ok"] as const)(
  "R05-AC5·6 복구(%s)는 한 번만 허용하고 원상태를 입증하지 못하면 연결 해제를 요구한다",
  async (fault) => {
    const rpc = await session()
    let active = true
    const rollback = await implementation(rpc, before, after, () => {
      if (!active) throw new DesktopError("stale")
    })
    rpc.reply.mockImplementation((type, data) => {
      if (fault === "plan" && type === "set_host_tools") return {}
      if (type === "set_todos") {
        if (fault === "todo") return { todoPhases: after }
        if (fault === "state") rpc.state.dumpTools = []
      }
      return data
    })
    if (fault === "stale") active = false
    const restoring = rollback()
    const duplicate = rollback()
    await Promise.all([
      fault === "ok"
        ? expect(restoring).resolves.toBeUndefined()
        : expect(restoring).rejects.toThrow(new DesktopError("disconnected")),
      expect(duplicate).rejects.toThrow(new DesktopError("stale")),
    ])
    const count = rpc.request.mock.calls.length
    await expect(rollback()).rejects.toThrow(new DesktopError("stale"))
    expect(rpc.request).toHaveBeenCalledTimes(count)
    expect(rpc.effects).toEqual(
      fault === "stale"
        ? [after, implement]
        : fault === "plan"
          ? [after, implement, plan]
          : [after, implement, plan, before],
    )
  },
)
