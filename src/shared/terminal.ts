import { z } from "zod"
import { operation } from "./ipc"

const id = z.uuid().lowercase()
const target = z.strictObject({ projectId: id, workspaceId: id })
const identity = target.extend({ terminalId: id, generation: id, seq: z.int().nonnegative() })
const tab = identity.extend({ delivery: z.enum(["ok", "lost"]) })
const size = { cols: z.int().min(1).max(500), rows: z.int().min(1).max(300) }
const shellId = z
  .string()
  .regex(/^(?:powershell|cmd|git-bash|wsl:[a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/)
export function shellName(id: string) {
  switch (id) {
    case "cmd":
      return "CMD"
    case "powershell":
      return "Windows PowerShell"
    case "git-bash":
      return "Git Bash"
    default:
      return id.replace(/^wsl:/, "WSL: ")
  }
}
const item = z.strictObject({
  id,
  title: z.string().min(1).max(100),
  command: z.string().min(1).max(2048),
  revision: z.int().positive(),
})
const revision = z.string().regex(/^[0-9a-f]{64}$/)
const buttons = z.strictObject({ items: z.array(item), revision })
const ticket = tab.extend({ delivery: z.literal("ok"), seq: z.literal(0) })
const known = tab.extend({ revision, shortcutId: id })
const key = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => {
    if (!/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return true
    if (value.length === 1) {
      const c = value.charCodeAt(0)
      return (c > 0 && c <= 31) || c === 127
    }
    return (
      value.startsWith("\x1b") &&
      /^(?:\[[0-9;?]{0,24}[A-Za-z~]|O[A-Z]|[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}])$/u.test(value.slice(1))
    )
  })
const paste = z
  .string()
  .min(1)
  .max(65536)
  .refine(
    (value) => !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value.replace(/[\r\n\t]/g, "")),
  )
const path = z.string().min(1).max(32767)
const orphan = identity.extend({ delivery: z.literal("pending") })
const pending = z.array(orphan.extend({ displayPath: path, shellId }))
const noData = z.null()
export type TerminalTarget = z.infer<typeof target>
export type TerminalKey = z.infer<typeof tab>
export type TerminalButtons = z.infer<typeof buttons>
export type TerminalPending = z.infer<typeof pending>
export const terminalEvent = z.discriminatedUnion("type", [
  tab.extend({ type: z.literal("data"), text: z.string().max(16 * 1024) }),
  identity.extend({
    type: z.literal("exit"),
    delivery: z.enum(["closed", "lost", "pending"]),
    code: z.int().optional(),
  }),
])
export type TerminalEvent = z.infer<typeof terminalEvent>
export const terminalChannel = "terminal:output"
export const terminalApi = {
  target: operation(
    "terminal:target",
    target,
    z.strictObject({
      ticket,
      displayPath: path,
      shells: z.array(z.strictObject({ id: shellId, name: z.string().min(1).max(150) })),
    }),
  ),
  open: operation(
    "terminal:open",
    ticket.extend({ shellId, ...size }),
    z.strictObject({ name: z.string().min(1).max(180), fixed: z.boolean() }),
  ),
  focus: operation("terminal:focus", tab.nullable(), noData),
  input: operation("terminal:input", tab.extend({ text: key }), noData),
  paste: operation("terminal:paste", tab.extend({ text: paste }), noData),
  resize: operation("terminal:resize", tab.extend(size), noData),
  ack: operation("terminal:ack", tab, noData),
  close: operation("terminal:close", tab, noData),
  pending: operation("terminal:pending", z.strictObject({}), pending),
  recheck: operation("terminal:recheck", orphan, pending),
  shortcuts: operation("terminal:shortcuts", tab, buttons),
  shortcut: operation("terminal:shortcut", known, noData),
  saveShortcut: operation(
    "terminal:saveShortcut",
    known.extend({
      shortcutId: id.optional(),
      title: item.shape.title,
      command: item.shape.command,
    }),
    buttons,
  ),
  deleteShortcut: operation("terminal:deleteShortcut", known, buttons),
}
