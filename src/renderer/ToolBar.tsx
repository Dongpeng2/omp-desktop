import { useEffect, useRef, useState } from "react"
import type { ToolState } from "../shared/tools"
import { PlanDialog } from "./PlanDialog"
import { ToolActivity } from "./ToolActivity"
import { ToolRequestDialog } from "./ToolRequestDialog"
import type { useChat } from "./useChat"

type Actions = ReturnType<typeof useChat>["toolActions"]
export function ToolBar({
  ko,
  tools,
  actions,
  ready,
  draftEmpty,
}: {
  ko: boolean
  tools: ToolState
  actions: Actions
  ready: boolean
  draftEmpty: boolean
}) {
  const [hidden, setHidden] = useState<string>()
  const [editing, setEditing] = useState(false)
  const token = useRef<string | undefined>(undefined)
  const { plan, requests } = tools
  const request = requests[0]
  const visible = request && request.id !== hidden
  const cancel = () => {
    if (token.current) actions.cancelReview(token.current)
    token.current = undefined
  }
  const close = () => {
    cancel()
    setEditing(false)
  }
  useEffect(() => {
    if (!plan || visible) setEditing(false)
  }, [plan, visible])
  return (
    <>
      <div className="actions">
        {request && (
          <button type="button" onClick={() => setHidden(undefined)}>
            {ko ? "응답 대기" : "Awaiting response"} · {requests.length}
          </button>
        )}
        {plan && (
          <button type="button" disabled={!!request} onClick={() => setEditing(true)}>
            {ko ? "계획 검토" : "Review plan"}
          </button>
        )}
        <ToolActivity ko={ko} tools={tools} onForget={actions.forget} />
      </div>
      {visible && (
        <ToolRequestDialog
          ko={ko}
          key={request.id}
          request={request}
          call={
            request.kind === "permission"
              ? tools.calls.find((c) => c.id === request.call)
              : undefined
          }
          onAnswer={(answer) => actions.answer(request.id, answer)}
          onHide={() => setHidden(request.id)}
        />
      )}
      {editing && plan && !request && (
        <PlanDialog
          ko={ko}
          key={plan.revision}
          plan={plan}
          ready={ready}
          draftEmpty={draftEmpty}
          onEdit={(goal, steps) => {
            cancel()
            return actions.edit({ goal, steps })
          }}
          onReject={async () => {
            cancel()
            await actions.edit(null)
            close()
          }}
          onReview={async () => {
            const review = await actions.review()
            token.current = review.id
            return review
          }}
          onImplement={async (id, revision) => {
            token.current = undefined
            await actions.implement(id, revision)
            close()
          }}
          onClose={close}
          onRevise={() => {
            close()
            document.querySelector<HTMLTextAreaElement>(".composer-input textarea")?.focus()
          }}
        />
      )}
    </>
  )
}
