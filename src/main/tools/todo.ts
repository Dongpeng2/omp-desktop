import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { type TodoPhases, todoPhases } from "../../shared/todo"
import { DesktopError } from "../ipc"
import { type Rpc, RpcError } from "../omp/rpc"

const state = z.object({ todoPhases })

function rpcFailure(error: unknown) {
  return new DesktopError(error instanceof RpcError ? error.code : "io")
}

function phasesOf(data: unknown) {
  if (data instanceof DesktopError) throw data
  const result = state.safeParse(data)
  if (!result.success) throw new DesktopError("unsupported")
  return result.data.todoPhases
}

export class Todos {
  constructor(private readonly rpc: Pick<Rpc, "request">) {}

  private getState() {
    return this.rpc.request("get_state").catch(rpcFailure)
  }

  async read(): Promise<TodoPhases> {
    return phasesOf(await this.getState())
  }

  async replace(expected: TodoPhases, next: TodoPhases, check: () => void): Promise<TodoPhases> {
    const previous = todoPhases.safeParse(expected)
    const intended = todoPhases.safeParse(next)
    if (!previous.success || !intended.success) throw new DesktopError("invalid")
    check()
    const before = await this.getState()
    check()
    if (!isDeepStrictEqual(phasesOf(before), previous.data)) throw new DesktopError("conflict")

    // 응답이 실패하거나 목록과 달라도 세대가 유효하면 실상태를 다시 읽는다.
    const phases = intended.data
    const reply = await this.rpc.request("set_todos", { phases }).catch(rpcFailure)
    check()
    const current = await this.getState()
    check()
    const after = phasesOf(current)
    if (!isDeepStrictEqual(phasesOf(reply), phases) || !isDeepStrictEqual(after, phases))
      throw new DesktopError("conflict")
    return after
  }
}
