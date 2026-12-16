import { useReducer, useState } from "react"
import type { Draft } from "../shared/chat"
import { commentMatches } from "../shared/code-comment"
import type { CodeFeedback } from "../shared/files"
import type { ErrorCode } from "../shared/ipc"
import type { Scope } from "../shared/session"
import { failure } from "./useSessions"

function editor(
  { projectId, workspaceId, sessionId }: Scope,
  generation: string,
  initial: Draft,
  update: () => void,
) {
  let body = initial.body
  let edits = 0
  let composing = false
  let handingOff = false
  function composition(active: boolean) {
    composing = active
    edits++
  }
  let saved = initial
  let pending: Promise<void> | undefined
  let error: ErrorCode | undefined
  let comment:
    | { state: "pending" | "uncertain"; operation: string; feedback: CodeFeedback }
    | undefined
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
        error = failure(reason)
        update()
      },
    )
  }

  function change(next: string) {
    if (next === body) return
    edits++
    if (comment) return
    if (reservation) reservation.edited = true
    body = next
    update()
    save()
  }

  function release() {
    reservation?.done.resolve()
    reservation = undefined
    if (comment) {
      comment = undefined
      update()
    }
  }

  async function reserve() {
    if (reservation) throw new Error("busy")
    // 이전 쓰기를 기다리는 중에도 전송을 누른 시점의 본문을 고정한다.
    reservation = { body, edited: false, done: Promise.withResolvers<void>() }
    save()
    while (pending) await pending
    if (error) {
      release()
      throw new Error(error)
    }
    // 같은 버전 재시도에서도 이전 요청의 ACK는 구분해야 한다.
    reservation.sent = { ...saved }
    return reservation.sent
  }

  async function confirmComment(action: "append" | "check", sent: Draft) {
    const attempt = comment
    if (!attempt || reservation?.sent !== sent) throw new Error("stale")
    const key = {
      link: { projectId, workspaceId, sessionId, generation },
      operation: attempt.operation,
      revision: sent.revision,
    }
    try {
      const reply = await window.desktop.files.selection(
        action === "append" ? { ...attempt.feedback, ...key, action } : { ...key, action },
      )
      if (reservation?.sent !== sent || comment !== attempt) throw new Error("stale")
      if (!reply.ok) {
        const { code } = reply.error
        // 쓰기 직후의 오류도 io로 오므로 재확인 전에는 예약을 풀지 않는다.
        if (action === "append" && code !== "io" && code !== "timeout" && code !== "disconnected")
          release()
        throw new Error(code)
      }
      const result = reply.data
      if (action === "check" && result.status === "unchanged") {
        release()
        return result.status
      }
      if (
        result.status !== "appended" ||
        result.draft.revision !== sent.revision + 1 ||
        !commentMatches(sent.body, attempt.feedback, result.draft.body)
      )
        throw new Error("stale")
      saved = result.draft
      body = saved.body
      release()
      return result.status
    } catch (reason) {
      const code = failure(reason)
      if (comment === attempt) {
        // preload는 요청 검사 실패만 호출 전에 invalid로 거절한다.
        if (action === "append" && code === "invalid") release()
        else {
          attempt.state = "uncertain"
          update()
        }
      }
      throw new Error(code)
    }
  }

  async function addComment(feedback: CodeFeedback) {
    if (composing || handingOff || reservation) throw new Error("busy")
    if (error) throw new Error(error)
    const before = edits
    comment = {
      state: "pending",
      operation: crypto.randomUUID(),
      feedback: structuredClone(feedback),
    }
    update()
    const sent = await reserve()
    if (before !== edits) {
      release()
      throw new Error("busy")
    }
    await confirmComment("append", sent)
  }

  async function checkComment() {
    if (comment?.state !== "uncertain" || !reservation?.sent) throw new Error("busy")
    comment.state = "pending"
    update()
    return confirmComment("check", reservation.sent)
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
    release()
    save(retyped)
  }

  function reject(sent: Draft) {
    ack(sent, saved)
  }

  async function flush() {
    if (comment) throw new Error("busy")
    save()
    while (pending || reservation) {
      await (pending ?? reservation?.done.promise)
      if (comment) throw new Error("busy")
    }
    if (error) throw new Error(error)
    return saved
  }

  async function handoff() {
    if (composing || handingOff || reservation) throw new Error("busy")
    handingOff = true
    const before = edits
    try {
      const { revision } = await flush()
      if (before !== edits || reservation || pending || body !== saved.body) throw new Error("busy")
      return { projectId, workspaceId, sessionId, generation, revision }
    } finally {
      handingOff = false
    }
  }

  return {
    projectId,
    workspaceId,
    sessionId,
    generation,
    view: () => ({
      body,
      change,
      flush,
      reserve,
      ack,
      reject,
      error,
      composition,
      handoff,
      addComment,
      checkComment,
      commentState: comment?.state,
    }),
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
