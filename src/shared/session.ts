import { z } from "zod"
import { operation } from "./ipc"
import { toolMode } from "./tools"

const id = z.uuid()
const path = z.string().min(1).max(32767)
const project = z.strictObject({ projectId: id })
const location = project.extend({ workspaceId: id })
export const scopeSchema = location.extend({ sessionId: id })
export type Scope = z.infer<typeof scopeSchema>
const kind = z.enum(["local", "worktree"])
const workspace = location.extend({ kind, displayPath: path })
export type Workspace = z.infer<typeof workspace>
const folder = z.enum(["active", "archived", "deleted"])
export type Folder = z.infer<typeof folder>
const entry = scopeSchema.extend({ revision: z.int().positive() })
export const sessionSchema = entry.extend({
  title: z.string().max(4096),
  pinned: z.boolean(),
  folder,
  kind,
  state: z.enum([
    "idle",
    "running",
    "approval",
    "question",
    "completed",
    "aborted",
    "error",
    "unknown",
  ]),
})
export type Session = z.infer<typeof sessionSchema>
const edit = z.discriminatedUnion("action", [
  entry.extend({ action: z.literal("rename"), title: z.string().min(1).max(512) }),
  entry.extend({ action: z.literal("pin"), pinned: z.boolean() }),
  entry.extend({ action: z.enum(["archive", "delete", "restore", "purge"]) }),
])
export type Edit = z.infer<typeof edit>
const cursor = z.string().min(1).max(8192)
const message = z.strictObject({
  role: z.enum(["user", "assistant", "tool"]),
  text: z.string().max(64 * 1024 * 1024),
  stopped: z.boolean().optional(),
})
export type Message = z.infer<typeof message>
export const pageSchema = z.strictObject({
  messages: z.array(message).max(256),
  nextCursor: cursor.optional(),
  totalMessages: z.int().nonnegative(),
})
export type Page = z.infer<typeof pageSchema>
export const draft = z.strictObject({
  body: z.string().max(1024 * 1024),
  revision: z.int().nonnegative(),
})
export const snapshot = z.strictObject({
  session: sessionSchema,
  workspace,
  generation: id,
  model: z
    .strictObject({
      provider: z.string().max(256),
      id: z.string().max(1024),
      name: z.string().max(1024),
    })
    .optional(),
  thinking: z.string().max(128).optional(),
  draft,
  history: pageSchema,
})
export type Snapshot = z.infer<typeof snapshot>
export const disconnected = scopeSchema.extend({ generation: id })
const branch = z.string().min(1).max(240)
const gitStatus = z.strictObject({
  state: z.enum(["unavailable", "local", "unborn", "ready"]),
  branch: z.string().max(4096).optional(),
  changes: z.int().nonnegative().optional(),
})
export type GitStatus = z.infer<typeof gitStatus>
const intent = project.extend({
  id,
  displayPath: path,
  branch,
  oid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
})
export type WorktreeIntent = z.infer<typeof intent>

export const sessionApi = {
  list: operation(
    "session:list",
    z.strictObject({ projectId: id.optional(), folder, query: z.string().max(512) }),
    z.array(sessionSchema),
  ),
  create: operation("session:create", location, snapshot),
  open: operation("session:open", scopeSchema, snapshot),
  tools: operation("session:tools", disconnected.extend({ mode: toolMode.nullable() }), snapshot),
  edit: operation(
    "session:edit",
    edit,
    z.strictObject({ session: sessionSchema.optional(), opened: snapshot.optional() }),
  ),
  history: operation(
    "session:history",
    scopeSchema.extend({ generation: id, cursor: cursor.optional() }),
    pageSchema,
  ),
  draft: operation("session:draft", scopeSchema.extend(draft.shape), draft),
  status: operation(
    "session:status",
    location,
    z.strictObject({ git: gitStatus, pending: z.array(intent), worktrees: z.array(workspace) }),
  ),
  worktree: operation(
    "session:worktree",
    z.union([project.extend({ branch }), project.extend({ intentId: id })]),
    workspace,
  ),
}
