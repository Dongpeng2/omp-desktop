import { DesktopError } from "../ipc"
import type { Frame, Rpc } from "../omp/rpc"
import { interactive } from "./run"

type Replies = Pick<Rpc, "notify" | "terminate">

// 응답을 보낼 수 있는 ID는 실행이 끝나도 같은 연결에서 재사용하지 않는다.
export class ToolChannel {
  private rpc?: Replies
  private readonly seen = new Set<string>()
  attach(rpc: Replies) {
    this.rpc = rpc
  }
  accept(frame: Frame, owned: boolean) {
    if (!interactive(frame) && frame.type !== "host_tool_call" && frame.type !== "host_tool_cancel")
      return owned
    const { id } = frame
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 256 ||
      /[\s\p{C}\p{Default_Ignorable_Code_Point}]/u.test(id)
    )
      throw new DesktopError("invalid")
    if (this.seen.has(id)) throw new DesktopError("stale")
    if (this.seen.size >= 65536) throw new DesktopError("unsupported")
    this.seen.add(id)
    if (owned) return true
    if (frame.type === "host_tool_call") throw new DesktopError("denied")
    if (frame.type === "extension_ui_request" && frame.method !== "cancel") {
      const rpc = this.rpc
      if (!rpc) throw new DesktopError("disconnected")
      void rpc
        .notify({ type: "extension_ui_response", id, cancelled: true })
        .catch(() => rpc.terminate())
    }
    return false
  }
}
