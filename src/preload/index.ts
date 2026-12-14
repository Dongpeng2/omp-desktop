import { contextBridge, ipcRenderer } from "electron"
import type { z } from "zod"
import { appApi, type Operation } from "../shared/ipc"

async function call<I, O>(op: Operation<I, O>, input: I) {
  const requestId = crypto.randomUUID()
  const request = op.request.safeParse({ requestId, input })
  if (!request.success) throw new Error("invalid")
  const response = op.response.safeParse(await ipcRenderer.invoke(op.channel, request.data))
  if (!response.success || response.data.requestId !== requestId) throw new Error("disconnected")
  return response.data
}

const desktop = {
  app: {
    snapshot: () => call(appApi.snapshot, {}),
    preferences: (input: z.infer<typeof appApi.preferences.request>["input"]) =>
      call(appApi.preferences, input),
  },
}

if (process.isMainFrame) contextBridge.exposeInMainWorld("desktop", desktop)

declare global {
  interface Window {
    desktop: typeof desktop
  }
}
