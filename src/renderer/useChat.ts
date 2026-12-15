import { useLayoutEffect, useRef, useState } from "react"
import type {
  ChatState,
  ChatUpdate,
  Delivery,
  Draft,
  ModelChoice,
  Options,
  SessionKey,
} from "../shared/chat"
import type { ErrorCode } from "../shared/ipc"
import type { ApprovalMode } from "../shared/runtime"
import type { Snapshot } from "../shared/session"
import type { Plan, ToolAnswer } from "../shared/tools"
import { useDraft } from "./useDraft"
import { failure, value } from "./useSessions"

type Action = "send" | "choose" | "stop" | "remove" | "take" | "discard"

function subscription(
  link: SessionKey,
  initial: ChatState,
  publish: (chat: ChatState) => void,
  select: (options?: Options) => void,
  pending: (busy: boolean) => void,
  completed: (rows: ChatState["messages"]) => void,
) {
  const api = window.desktop.chat
  let current = initial
  let missing = -1
  let ticket = 0
  let reading = false
  let initialized = false

  function matches(key: SessionKey) {
    return (
      key.projectId === link.projectId &&
      key.workspaceId === link.workspaceId &&
      key.sessionId === link.sessionId &&
      key.generation === link.generation
    )
  }

  function apply(state: ChatState) {
    if (!matches(state)) throw new Error("stale")
    if (state.seq < current.seq) return
    // Bridge only contiguous message_end rows until the original history replaces them.
    if (
      state.phase === "completed" &&
      current.phase === "running" &&
      current.runId &&
      state.seq === current.seq + 1 &&
      current.messages.length
    )
      completed(current.messages)
    current = state
    publish(state)
  }

  async function refresh() {
    if (reading) return
    const request = ++ticket
    reading = true
    pending(true)
    try {
      // A gap arriving during the read may be newer than the snapshot it returns.
      do {
        const target = missing
        const result = await value(api.view(link))
        if (request !== ticket) return
        apply(result.chat)
        if (current.seq < target) throw new Error("stale")
        if (!initialized || result.chat.seq === current.seq) select(result.options)
        initialized = true
      } while (current.seq < missing)
    } catch (reason) {
      if (request === ticket) apply({ ...current, warning: failure(reason) })
    } finally {
      if (request === ticket) {
        reading = false
        pending(false)
      }
    }
  }

  function update(event: ChatUpdate) {
    if (event.type === "summary") return
    const next = event.type === "state" ? event.chat : event
    if (!matches(next) || next.seq <= current.seq) return
    const gap = next.seq !== current.seq + 1
    if (event.type === "state") {
      apply(event.chat)
      if (!gap) return
    } else if (
      !gap &&
      current.runId === event.runId &&
      (current.phase === "running" || current.phase === "stopping")
    ) {
      apply({ ...current, seq: event.seq, stream: (current.stream ?? "") + event.delta })
      return
    }
    missing = Math.max(missing, next.seq)
    void refresh()
  }

  function start() {
    const unsubscribe = api.onUpdate(update)
    void refresh()
    return () => {
      unsubscribe()
      ticket++
      reading = false
    }
  }
  function checkSend(expected: ChatState) {
    if (
      reading ||
      current.warning ||
      current.runId !== expected.runId ||
      current.phase !== expected.phase
    )
      throw new Error("stale")
  }
  return { start, refresh, apply, checkSend }
}

export function useChat(
  active: Snapshot,
  mode: ApprovalMode,
  connected: boolean,
  completed: (rows: ChatState["messages"]) => void,
) {
  const { session, generation } = active
  const draft = useDraft(session, generation, active.draft)
  // SessionView is keyed by generation. Never spread session metadata into an IPC request.
  const [link] = useState<SessionKey>(() => ({
    projectId: session.projectId,
    workspaceId: session.workspaceId,
    sessionId: session.sessionId,
    generation,
  }))
  const api = window.desktop.chat
  const [chat, setChat] = useState<ChatState>(() => ({
    ...link,
    seq: 0,
    phase: "idle",
    messages: [],
    held: [],
    queue: [],
  }))
  const [options, setOptions] = useState<Options>()
  const [action, setAction] = useState<Action>()
  const [problem, setProblem] = useState<{ action: Action; code: ErrorCode }>()
  const busy = useRef(false)
  const live = useRef(false)
  const [syncing, setSyncing] = useState(true)
  const [feed] = useState(() =>
    subscription(link, chat, setChat, setOptions, setSyncing, completed),
  )
  useLayoutEffect(() => feed.start(), [feed])
  useLayoutEffect(() => {
    live.current = connected
    return () => {
      live.current = false
    }
  }, [connected])

  async function run(action: Action, perform: () => Promise<void>) {
    if (busy.current || !live.current) return
    busy.current = true
    setAction(action)
    setProblem(undefined)
    try {
      await perform()
    } catch (reason) {
      const code = failure(reason)
      if (code !== "cancelled") setProblem({ action, code })
    } finally {
      busy.current = false
      setAction(undefined)
    }
  }

  function withDraft(
    action: "send" | "take" | "discard",
    perform: (sent: Draft) => Promise<Draft>,
  ) {
    return run(action, async () => {
      const sent = await draft.reserve()
      try {
        if (!live.current) throw new Error("disconnected")
        draft.ack(sent, await perform(sent))
      } catch (reason) {
        draft.reject(sent)
        throw reason
      }
    })
  }

  const { runId } = chat
  let visible = chat
  if (action === "stop" && chat.phase === "running") visible = { ...chat, phase: "stopping" }
  if (!chat.warning && (problem?.code === "disconnected" || problem?.code === "timeout"))
    visible = { ...chat, warning: problem.code }
  const plan = chat.tools?.plan
  const toolActions = {
    async answer(id: string, answer: ToolAnswer) {
      if (!runId || !live.current) throw Error("stale")
      await value(api.answer({ ...link, runId, id, value: answer }))
    },
    async forget() {
      await value(api.forget(link))
    },
    async edit(proposal: Pick<Plan, "goal" | "steps"> | null) {
      if (!plan) throw Error("stale")
      await value(api.editPlan({ ...link, revision: plan.revision, proposal }))
    },
    async review() {
      if (!plan || busy.current || !live.current) throw Error("stale")
      feed.checkSend(chat)
      return value(api.review({ ...link, revision: plan.revision }))
    },
    cancelReview(id: string) {
      void run("send", async () => {
        await value(api.cancelReview({ ...link, id }))
      })
    },
    async implement(id: string, planRevision: number) {
      if (busy.current || !options?.confirmed || !live.current) throw Error("stale")
      busy.current = true
      setAction("send")
      setProblem(undefined)
      try {
        const sent = await draft.reserve()
        try {
          feed.checkSend(chat)
          if (sent.body || !live.current) throw Error("stale")
          const { model, thinking } = options
          const reply = await value(
            api.implement({
              ...link,
              revision: sent.revision,
              id,
              planRevision,
              model,
              thinking,
              mode,
            }),
          )
          draft.ack(sent, reply.draft, "plan")
          if (reply.problem) throw Error(reply.problem)
          return true
        } catch (reason) {
          draft.reject(sent)
          if (failure(reason) === "cancelled") return false
          throw reason
        }
      } catch (reason) {
        setProblem({ action: "send", code: failure(reason) })
        throw reason
      } finally {
        busy.current = false
        setAction(undefined)
      }
    },
  }
  const controls = {
    chat: visible,
    options,
    pending: syncing || !!action,
    locked: action === "take",
    body: draft.body,
    onBody: draft.change,
    onRetry() {
      setProblem(undefined)
      return feed.refresh()
    },
    onChoose(model: ModelChoice, thinking?: string) {
      return run("choose", async () =>
        setOptions(await value(api.choose({ ...link, model, thinking }))),
      )
    },
    onSend(kind: Delivery) {
      if (!options?.confirmed || (kind !== "prompt" && !runId)) return
      const { model, thinking } = options
      return withDraft("send", async (sent) => {
        feed.checkSend(chat)
        const result = await value(
          api.send({
            ...link,
            ...sent,
            mode,
            model,
            thinking,
            kind,
            ...(kind === "prompt" ? {} : { runId }),
          }),
        )
        return result.draft
      })
    },
    onStop() {
      if (runId)
        return run("stop", async () => feed.apply(await value(api.stop({ ...link, runId }))))
    },
    onRemove(id: string) {
      if (runId)
        return run("remove", async () =>
          feed.apply(await value(api.remove({ ...link, runId, id }))),
        )
    },
    onResolve(id: string, action: "take" | "discard") {
      return withDraft(action, async ({ revision }) => {
        const result = await value(api.resolve({ ...link, id, revision, action }))
        feed.apply(result.chat)
        return result.draft
      })
    },
  }
  return { controls, draft, problem, toolActions, syncing }
}
