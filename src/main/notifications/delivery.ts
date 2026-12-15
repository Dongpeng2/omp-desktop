import type { InboxPage } from "../../shared/notifications"
import type { Settings } from "../../shared/settings"

export function delivery(
  item: Pick<InboxPage["items"][number], "kind" | "sessionId">,
  settings: Settings["notifications"],
  foreground: boolean,
  ko: boolean,
) {
  if (foreground || !settings.desktop) return
  const label = ko
    ? { approval: "승인 요청", question: "질문", completed: "작업 완료", error: "작업 오류" }
    : {
        approval: "Approval requested",
        question: "Question",
        completed: "Task completed",
        error: "Task error",
      }
  return {
    title: label[item.kind],
    body: (ko ? "세션 " : "Session ") + item.sessionId.slice(0, 8),
    silent: !settings.sound,
  }
}
