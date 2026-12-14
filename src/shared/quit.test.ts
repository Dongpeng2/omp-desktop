import { expect, test } from "vitest"
import { quitBlocked } from "./ipc"

test.each(["quit", "approve", { reason: "busy", accept: true }, ["system"], null])(
  "R14-AC2 종료 알림으로 승인이나 명령을 받을 수 없다: %j",
  (value) => {
    expect(quitBlocked.safeParse(value).success).toBe(false)
  },
)
