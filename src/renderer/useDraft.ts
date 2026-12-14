import { useReducer, useState } from "react"
import type { Draft } from "../shared/chat"
import { type ErrorCode, errorCode } from "../shared/ipc"
import type { Scope } from "../shared/session"

function editor(
  { projectId, workspaceId, sessionId }: Scope,
  generation: string,
  initial: Draft,
  update: () => void,
) {
  let body = initial.body
  let edits = 0
  let composing = false
  function composition(active: boolean) {
    composing = active
    edits++
  }
  let saved = initial
  let pending: Promise<void> | undefined
  let error: ErrorCode | undefined
  let reservation:
    | { body: string; edited: boolean; sent?: Draft; done: PromiseWithResolvers<void> }
    | undefined

  async function write(body: string) {
    const reply = await window.desktop.session.draft({
      projectId,
      workspaceId,
      sessionId,
      revision: saved.revision,
      body,
    })
    if (!reply.ok) throw new Error(reply.error.code)
    if (reply.data.revision !== saved.revision + 1 || reply.data.body !== body)
      throw new Error("stale")
    saved = reply.data
  }

  function save(retyped = false) {
    const target = reservation?.body ?? body
    if (pending || error === "stale" || (!retyped && !error && saved.body === target)) return
    pending = write(target).then(
      () => {
        pending = undefined
        if (error) {
          error = undefined
          update()
        }
        save()
      },
      (reason) => {
        pending = undefined
        error =
          (reason instanceof Error && errorCode.safeParse(reason.message).data) || "disconnected"
        update()
      },
    )
  }

  function change(next: string) {
    if (next === body) return
    edits++
    if (reservation) reservation.edited = true
    body = next
    update()
    save()
  }

  async function reserve() {
    if (reservation) throw new Error("busy")
    // 이전 쓰기를 기다리는 중에도 전송을 누른 시점의 본문을 고정한다.
    reservation = { body, edited: false, done: Promise.withResolvers<void>() }
    save()
    while (pending) await pending
    if (error) {
      reservation.done.resolve()
      reservation = undefined
      throw new Error(error)
    }
    // 같은 버전 재시도에서도 이전 요청의 ACK는 구분해야 한다.
    reservation.sent = { ...saved }
    return reservation.sent
  }

  function ack(sent: Draft, actual: Draft, source?: "plan") {
    if (reservation?.sent !== sent) return
    const unchanged = actual.revision === sent.revision && actual.body === sent.body
    const cleared = actual.body === ""
    const taken = sent.body === "" && !reservation.edited
    const implemented =
      source === "plan" && !sent.body && cleared && actual.revision === sent.revision + 2
    if (
      !unchanged &&
      !implemented &&
      (actual.revision !== sent.revision + 1 || !(cleared || taken))
    ) {
      error = "stale"
      update()
    } else {
      saved = actual
      if (!reservation.edited && body !== actual.body) {
        body = actual.body
        update()
      }
    }
    const retyped = reservation.edited && unchanged
    reservation.done.resolve()
    reservation = undefined
    save(retyped)
  }

  function reject(sent: Draft) {
    ack(sent, saved)
  }

  async function flush() {
    save()
    while (pending || reservation) await (pending ?? reservation?.done.promise)
    if (error) throw new Error(error)
    return saved
  }

  async function handoff() {
    if (composing || reservation) throw new Error("busy")
    const before = edits
    const { revision } = await flush()
    if (before !== edits || reservation || pending || body !== saved.body) throw new Error("busy")
    return { projectId, workspaceId, sessionId, generation, revision }
  }

  return {
    projectId,
    workspaceId,
    sessionId,
    generation,
    view: () => ({ body, change, flush, reserve, ack, reject, error, composition, handoff }),
  }
}

export function useDraft(scope: Scope, generation: string, initial: Draft) {
  const [, update] = useReducer((n: number) => n + 1, 0)
  const [draft, setDraft] = useState(() => editor(scope, generation, initial, update))
  if (
    draft.generation !== generation ||
    draft.projectId !== scope.projectId ||
    draft.workspaceId !== scope.workspaceId ||
    draft.sessionId !== scope.sessionId
  ) {
    setDraft(editor(scope, generation, initial, update))
  }
  return draft.view()
}
