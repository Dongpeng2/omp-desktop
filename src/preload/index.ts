import { contextBridge, ipcRenderer } from "electron"
import { appApi, type Operation } from "../shared/ipc"
import { diagnosticsApi, projectApi, runtimeApi } from "../shared/runtime-api"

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
