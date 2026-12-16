import { randomUUID } from "node:crypto"
import { type BrowserWindow, ipcMain } from "electron"
import { type ErrorCode, errorCode, type Operation } from "../shared/ipc"

export class DesktopError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code)
  }
}

export function bindWindow(
  win: BrowserWindow,
  url: string,
  record: (code: ErrorCode, channel: string) => void,
  enter?: (channel: string) => () => void,
) {
  const channels: string[] = []
  win.once("closed", () => {
    for (const channel of channels) ipcMain.removeHandler(channel)
  })
  return function handle<I, O>(
    op: Operation<I, O>,
    run: (input: I) => O | Promise<O>,
    rejected?: (input: I) => void,
  ) {
    ipcMain.handle(op.channel, async (event, input: unknown) => {
      const request = op.request.safeParse(input)
      const requestId = request.success ? request.data.requestId : randomUUID()
      let verified = false
      try {
        if (
          win.isDestroyed() ||
          event.sender !== win.webContents ||
          !event.senderFrame ||
          event.senderFrame !== win.webContents.mainFrame ||
          event.senderFrame.url !== url
        ) {
          throw new DesktopError("denied")
        }
        if (!request.success) throw new DesktopError("invalid")
        verified = true
        const leave = enter?.(op.channel)
        try {
          const data = await run(request.data.input)
          return op.response.parse({ requestId, ok: true, data })
        } finally {
          leave?.()
        }
      } catch (error) {
        if (verified && request.success) rejected?.(request.data.input)
        const code =
          error instanceof Error && "code" in error
            ? (errorCode.safeParse(error.code).data ?? "io")
            : "io"
        if (code !== "cancelled") record(code, op.channel)
        return {
          requestId,
          ok: false,
          error: {
            code,
            messageKey: `error.${code}`,
            retryable: ["io", "timeout", "disconnected", "busy"].includes(code),
          },
        }
      }
    })
    channels.push(op.channel)
  }
}
