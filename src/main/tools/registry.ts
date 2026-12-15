import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { todoPhases } from "../../shared/todo"
import { DesktopError } from "../ipc"
import { type Rpc, RpcError } from "../omp/rpc"

const hidden = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u
const device = /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
const path = z
  .string()
  .min(1)
  .max(1024, { abort: true })
  .refine(
    (value) =>
      !hidden.test(value) &&
      !/[\p{Cc}<>:"\\|?*]/u.test(value) &&
      value
        .split("/")
        .every((part) => part && part === part.trim() && !part.endsWith(".") && !device.test(part)),
  )

const maxBytes = 1024 * 1024
const text = z
  .string()
  .max(maxBytes, { abort: true })
  .refine(
    (value) =>
      Buffer.byteLength(value) <= maxBytes &&
      !hidden.test(value) &&
      !/[\p{Cc}--[\t\r\n]]/v.test(value),
  )

function planText(limit: number) {
  return z
    .string()
    .min(1)
    .max(limit, { abort: true })
    .refine((value) => /\S/.test(value) && !hidden.test(value) && !/\p{Cc}/u.test(value))
}

function host<T extends string, A extends z.ZodType>(name: T, description: string, args: A) {
  const { $schema, ...parameters } = z.toJSONSchema(args, {
    // 19.6.x는 nullable 문자열의 anyOf를 이 형태로 바꿔 dumpTools에 싣는다.
    override({ zodSchema, jsonSchema }) {
      if (zodSchema instanceof z.ZodNullable && jsonSchema.anyOf) {
        Object.assign(jsonSchema, jsonSchema.anyOf[0], { type: ["string", "null"] })
        delete jsonSchema.anyOf
      }
    },
  })
  return {
    input: z.strictObject({ toolName: z.literal(name), args }),
    tool: { name, description, parameters },
  }
}

const read = host(
  "desk_read",
  "Read a UTF-8 file and its SHA-256 using a slash-separated project-relative path.",
  z.strictObject({ path }),
)
const change = host(
  "desk_change",
  "Change one project-relative file. Use / separators. Supply its prior SHA-256 (null to create) and full UTF-8 text up to 1 MiB (null to delete).",
  z
    .strictObject({
      path,
      before: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable(),
      text: text.nullable(),
    })
    .refine(({ before, text }) => before !== null || text !== null),
)
const todo = host(
  "desk_todo",
  "Replace the complete Todo list, including all phases and task statuses.",
  z.strictObject({ phases: todoPhases }),
)
const plan = host(
  "desk_plan",
  "Propose a goal and ordered steps for user review. This does not start implementation.",
  z.strictObject({
    goal: planText(1024),
    steps: z
      .custom<string[]>((value) => Array.isArray(value) && value.length <= 64)
      .pipe(z.array(planText(2048)).min(1).max(64)),
  }),
)

export const hostInput = z.discriminatedUnion("toolName", [
  read.input,
  change.input,
  todo.input,
  plan.input,
])
export type HostInput = z.infer<typeof hostInput>

const modes = {
  implement: [read.tool, change.tool, todo.tool],
  plan: [read.tool, plan.tool, todo.tool],
}
export type ToolMode = keyof typeof modes

// 서명본의 내장 ask는 호스트가 교체하지 않는다. 설명도 모델에 전달되므로 고정한다.
const ask = z.strictObject({
  name: z.literal("ask"),
  description: z
    .string()
    .length(3766, { abort: true })
    .refine(
      (value) =>
        createHash("sha256").update(value).digest("hex") ===
        "86d538d53b06c56777e2c4bf5b4c24748d4a3cefc9cbb10396e92103a10a4167",
    ),
  parameters: z.custom((value) =>
    isDeepStrictEqual(value, {
      type: "object",
      properties: { html: { type: "string", description: "one HTML <form>" } },
      required: ["html"],
      additionalProperties: false,
    }),
  ),
})

function rpcFailure(error: unknown) {
  return new DesktopError(error instanceof RpcError ? error.code : "io")
}

export function matchesTools(dump: unknown, mode?: ToolMode | "ask") {
  if (!Array.isArray(dump)) return false
  if (!mode) return dump.length === 0
  const expected = mode === "ask" ? [] : modes[mode]
  return (
    dump.length === expected.length + 1 &&
    dump.some((tool) => ask.safeParse(tool).success) &&
    expected.every((tool) => dump.some((actual) => isDeepStrictEqual(actual, tool)))
  )
}

export class Registry {
  constructor(private readonly rpc: Pick<Rpc, "request">) {}

  async select(mode: ToolMode, check: () => void): Promise<void> {
    const tools = modes[mode].map((tool) => ({ ...tool, loadMode: "essential" }))
    check()
    const reply = await this.rpc.request("set_host_tools", { tools }).catch(rpcFailure)
    check()
    if (reply instanceof DesktopError) throw reply
    if (!isDeepStrictEqual(reply, { toolNames: tools.map((tool) => tool.name) }))
      throw new DesktopError("unsupported")
    return this.verify(mode, check)
  }

  async verify(mode: ToolMode, check: () => void): Promise<void> {
    check()
    const state = await this.rpc.request("get_state").catch(rpcFailure)
    check()
    if (state instanceof DesktopError) throw state
    if (
      !state ||
      typeof state !== "object" ||
      !("dumpTools" in state) ||
      !matchesTools(state.dumpTools, mode)
    )
      throw new DesktopError("unsupported")
  }
}
