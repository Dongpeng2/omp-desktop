import { isUtf8 } from "node:buffer"
import { hash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { ApprovalMode } from "../../shared/runtime"
import { DesktopError } from "../ipc"
import { inspectFile, separate } from "../protection/objects"
import { assertScope, type Context, type Manifest } from "../protection/records"
import { publish } from "../protection/writer"
import { type RememberedReads, shareable } from "./disclosure"
import type { Host } from "./grants"
import type { Effect } from "./run"

export async function fileAction(
  ctx: Context,
  point: Manifest | undefined,
  mode: ApprovalMode,
  remembered: RememberedReads,
  host: Host,
  effect: Effect,
) {
  const { input } = host
  if (input.toolName !== "desk_change" && input.toolName !== "desk_read")
    throw new DesktopError("invalid")
  const { path } = input.args
  const check = () => {
    effect.check()
    assertScope(ctx)
    separate(ctx.root, ctx.objects.directory)
  }
  const observe = async () => {
    check()
    const current = await inspectFile(ctx.root, path, 1024 * 1024)
    check()
    return current
  }
  shareable(path, "")
  const { parentIdentity, before, bytes } = await observe()
  if (bytes && !isUtf8(bytes)) throw new DesktopError("unsupported")
  const old = bytes?.toString("utf8") ?? null
  shareable(path, old ?? "")
  if (input.toolName === "desk_read") {
    if (!before.exists || old === null) throw new DesktopError("notFound")
    const content = `sha256:${before.sha256}\n${old}`
    if (Buffer.byteLength(content) > 256 * 1024) throw new DesktopError("unsupported")
    const proof = { path, hash: before.sha256, fileId: before.identity, parentId: parentIdentity }
    if (mode === "always-ask-cached" && !remembered.allows(proof)) {
      const keep = await effect.confirm({ kind: "read", path, hash: before.sha256 })
      const current = await observe()
      if (parentIdentity !== current.parentIdentity || !isDeepStrictEqual(before, current.before))
        throw new DesktopError("conflict")
      if (keep) remembered.remember(proof)
    }
    return content
  }
  if (!point) throw new DesktopError("denied")
  const { text } = input.args
  if (input.args.before !== (before.exists ? before.sha256 : null) || text === old)
    throw new DesktopError("conflict")
  shareable(path, text ?? "")
  if (mode === "always-ask" || mode === "always-ask-cached")
    await effect.confirm({ kind: "write", path, before: old, after: text })
  check()
  const after = text === null ? null : Buffer.from(text)
  const write = { ...ctx, assertAccess: check }
  await publish(write, [
    {
      actor: {
        kind: "ai-write",
        checkpointId: point.id,
        runId: point.runId,
        toolCallId: host.toolCallId,
        callId: host.id,
        argsHash: hash("sha256", JSON.stringify(input.args)),
      },
      relativePath: path,
      parentIdentity,
      before,
      after,
      index: point.index,
    },
  ])
  const digest = after && hash("sha256", after)
  effect.call.applied = { path, before: input.args.before, after: digest }
  remembered.clear()
  return JSON.stringify({ path, sha256: digest })
}
