import { z } from "zod"
import { receipt } from "./chat"
import { operation } from "./ipc"
import { pageSchema, snapshot } from "./session"

export const noticeId = z.uuidv4().lowercase()
export const availability = z.enum([
  "active",
  "archived",
  "deleted",
  "missing",
  "retired",
  "untrusted",
])
// Display labels are resolved from the current index, never stored with the event.
export const noticeRow = z.object({
  id: noticeId,
  sessionId: noticeId,
  project: z.string().max(32767),
  title: z.string().max(4096).nullable(),
  kind: z.enum(["approval", "question", "completed", "error"]),
  createdAt: z.int(),
  readAt: z.int().nullable(),
  availability,
})
const inbox = z.strictObject({
  items: z.array(noticeRow).max(50),
  unread: z.int().nonnegative(),
  nextCursor: noticeId.optional(),
})
export type InboxPage = z.infer<typeof inbox>
const proof = z.strictObject({ id: noticeId, receipt: noticeId })
const display = proof.extend({
  generation: noticeId.optional(),
  status: z.enum([
    "archived",
    "deleted",
    "missing",
    "retired",
    "untrusted",
    "handled",
    "unconfirmed",
    "error",
    "result",
    "request",
  ]),
  requestId: noticeId.optional(),
  messages: pageSchema.shape.messages.optional(),
})
export type NoticeDisplay = z.infer<typeof display>
export const notificationApi = {
  list: operation("notifications:list", z.strictObject({ cursor: noticeId.optional() }), inbox),
  open: operation(
    "notifications:open",
    z.strictObject({ id: noticeId, editor: receipt.nullable() }),
    z.strictObject({ opened: snapshot.optional(), display }),
  ),
  seen: operation("notifications:seen", proof, z.null()),
}
