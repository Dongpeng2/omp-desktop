import { z } from "zod"
import { DesktopError } from "../ipc"
import { matchesTools, type ToolMode } from "../tools/registry"
import type { Frame, Rpc } from "./rpc"

const state = z.object({
  sessionId: z.string().min(1),
  isStreaming: z.boolean(),
  isSettled: z.boolean(),
})

export const restricted: readonly string[] = [
  "--offline",
  "--no-tools",
  "--no-extensions",
  "--no-lsp",
  "--no-pty",
  "--no-title",
  "--no-skills",
  "--no-context-files",
  "--no-rules",
]
export const inspectionModel = "openai/gpt-5.2"

export function guardFrame(frame: Frame, controlled: boolean) {
  if (frame.type === "notice" && frame.source === "session-persistence")
    throw new DesktopError("io")
  if (
    !controlled &&
    frame.type === "extension_ui_request" &&
    !["notify", "setStatus", "setWidget", "setTitle"].includes(String(frame.method))
  )
    throw new DesktopError("unsupported")
}

export async function checkRestricted(rpc: Rpc, management = false, toolMode?: ToolMode | "ask") {
  const data = await rpc.request("get_state")
  const safe = state
    .extend({
      dumpTools: z.unknown(),
      model: z.object({ provider: z.string(), id: z.string() }).optional(),
    })
    .safeParse(data)
  if (!safe.success || !matchesTools(safe.data.dumpTools, toolMode))
    throw new DesktopError("unsupported")
  const { model, isStreaming, isSettled } = safe.data
  if (isStreaming || !isSettled) throw new DesktopError("busy")
  if (management && (!model || `${model.provider}/${model.id}` !== inspectionModel))
    throw new DesktopError("unsupported")
}
