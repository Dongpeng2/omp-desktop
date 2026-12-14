import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron"
import type { z } from "zod"
import { catalogApi } from "../shared/catalog"
import { appApi, type Operation } from "../shared/ipc"
import { checkpointApi } from "../shared/recovery"
import { diagnosticsApi, projectApi, runtimeApi } from "../shared/runtime-api"
import { disconnected, sessionApi } from "../shared/session"

async function call<I, O>(op: Operation<I, O>, input: I) {
  const requestId = crypto.randomUUID()
  const request = op.request.safeParse({ requestId, input })
  if (!request.success) throw new Error("invalid")
  const response = op.response.safeParse(await ipcRenderer.invoke(op.channel, request.data))
  if (!response.success || response.data.requestId !== requestId) throw new Error("disconnected")
  return response.data
}

function method<I, O>(op: Operation<I, O>) {
  return (input: I) => call(op, input)
}

const desktop = {
  app: {
    snapshot: () => call(appApi.snapshot, {}),
    preferences: method(appApi.preferences),
    settingsTransfer: method(appApi.settingsTransfer),
    diagnostics: method(diagnosticsApi),
  },
  runtime: {
    inspect: () => call(runtimeApi.inspect, {}),
    select: method(runtimeApi.select),
    check: method(runtimeApi.check),
    install: method(runtimeApi.install),
    catalog: () => call(catalogApi, {}),
  },
  checkpoint: {
    list: method(checkpointApi.list),
    preview: method(checkpointApi.preview),
    restore: method(checkpointApi.restore),
    acknowledge: method(checkpointApi.acknowledge),
  },
  session: {
    list: method(sessionApi.list),
    create: method(sessionApi.create),
    open: method(sessionApi.open),
    edit: method(sessionApi.edit),
    history: method(sessionApi.history),
    draft: method(sessionApi.draft),
    status: method(sessionApi.status),
    worktree: method(sessionApi.worktree),
    onDisconnect(callback: (evt: z.infer<typeof disconnected>) => void) {
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        const result = disconnected.safeParse(payload)
        if (result.success) callback(result.data)
      }
      ipcRenderer.on("session:disconnected", listener)
      return () => {
        ipcRenderer.off("session:disconnected", listener)
      }
    },
  },
  project: {
    list: () => call(projectApi.list, {}),
    pick: () => call(projectApi.pick, {}),
    trust: method(projectApi.trust),
    select: method(projectApi.select),
    revoke: method(projectApi.revoke),
    permission: method(projectApi.permission),
  },
}

if (process.isMainFrame) contextBridge.exposeInMainWorld("desktop", desktop)

declare global {
  interface Window {
    desktop: typeof desktop
  }
}
