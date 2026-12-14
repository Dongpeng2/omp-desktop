import { isDeepStrictEqual } from "node:util"
import type { TodoPhases } from "../../shared/todo"
import { DesktopError } from "../ipc"
import type { Rpc } from "../omp/rpc"
import { Registry } from "./registry"
import { Todos } from "./todo"

export async function implementation(
  rpc: Pick<Rpc, "request">,
  before: TodoPhases,
  after: TodoPhases,
  check: () => void,
): Promise<() => Promise<void>> {
  const original = structuredClone(before)
  const intended = structuredClone(after)
  const registry = new Registry(rpc)
  let written = false
  let switching = false
  let recoverable = true
  const todos = new Todos({
    request(...args) {
      // replace의 사전 대조 실패와 적용 여부가 불명확한 쓰기 실패를 구별한다.
      if (args[0] === "set_todos") written = true
      return rpc.request(...args)
    },
  })

  function guard() {
    try {
      check()
    } catch (error) {
      recoverable = false
      throw error
    }
  }

  function read() {
    guard()
    return todos.read().finally(guard)
  }

  async function rollback() {
    if (!recoverable) throw new DesktopError("stale")
    recoverable = false
    try {
      if (switching) await registry.select("plan", check)
      else await registry.verify("plan", check)
      const current = await read()
      if (!isDeepStrictEqual(current, original)) {
        if (!isDeepStrictEqual(current, intended)) throw new DesktopError("conflict")
        await todos.replace(intended, original, check)
        await registry.verify("plan", check)
      }
      check()
    } catch {
      throw new DesktopError("disconnected")
    }
  }

  await registry.verify("plan", check)
  if (!isDeepStrictEqual(await read(), original)) throw new DesktopError("conflict")
  try {
    await todos.replace(original, intended, guard)
    switching = true
    await registry.select("implement", guard)
    if (!isDeepStrictEqual(await read(), intended)) throw new DesktopError("conflict")
    guard()
    return rollback
  } catch (error) {
    if (!written) throw error
    if (!recoverable) throw new DesktopError("disconnected")
    await rollback()
    throw error
  }
}
