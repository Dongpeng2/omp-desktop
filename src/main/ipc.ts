import { randomUUID } from "node:crypto"
import { type BrowserWindow, ipcMain } from "electron"
import type { ErrorCode, Operation } from "../shared/ipc"

export class DesktopError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code)
  }
}

export function bindWindow(win: BrowserWindow, url: string) {
  return function handle<I, O>(op: Operation<I, O>, run: (input: I) => O | Promise<O>) {
    ipcMain.handle(op.channel, async (event, input: unknown) => {
      const request = op.request.safeParse(input)
      const requestId = request.success ? request.data.requestId : randomUUID()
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
        const data = await run(request.data.input)
        return op.response.parse({ requestId, ok: true, data })
      } catch (error) {
        const code = error instanceof DesktopError ? error.code : "io"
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
    win.once("closed", () => ipcMain.removeHandler(op.channel))
  }
}
