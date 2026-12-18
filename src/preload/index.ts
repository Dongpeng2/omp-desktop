import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron"
import type { z } from "zod"
import {
  agentDefinitionBodyApi,
  agentDefinitionsApi,
  closeAgentDefinitionsApi,
  compareAgentDefinitionApi,
  previewAgentDefinitionDeleteApi,
} from "../shared/agent-definitions"
import { catalogApi, recordedRolesApi } from "../shared/catalog"
import { changesApi } from "../shared/changes"
import { chatApi, chatUpdate, flushRequest } from "../shared/chat"
import { filesApi } from "../shared/files"
import { appApi, type Operation, quitBlocked } from "../shared/ipc"
import { noticeId, notificationApi } from "../shared/notifications"
import { checkpointApi } from "../shared/recovery"
import { rulesApi } from "../shared/rules"
import { diagnosticsApi, projectApi, runtimeApi } from "../shared/runtime-api"
import { disconnected, sessionApi } from "../shared/session"
import { type TerminalEvent, terminalApi, terminalChannel, terminalEvent } from "../shared/terminal"
import { updateSnapshot, desktopUpdateApi as updates, updatesChanged } from "../shared/updates"
import { usageApi } from "../shared/usage"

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

function subscribe<T>(channel: string, schema: z.ZodType<T>) {
  return (callback: (message: T) => void) => {
    const listen = (_event: IpcRendererEvent, payload: unknown) => {
      const result = schema.safeParse(payload)
      if (result.success) callback(result.data)
    }
    ipcRenderer.on(channel, listen)
    return () => {
      ipcRenderer.off(channel, listen)
    }
  }
}

const desktop = {
  app: {
    snapshot: () => call(appApi.snapshot, {}),
    preferences: method(appApi.preferences),
    settingsTransfer: method(appApi.settingsTransfer),
    diagnostics: method(diagnosticsApi),
    onQuitBlocked: subscribe("app:quit-blocked", quitBlocked),
  },
  rules: {
    inspect: method(rulesApi.inspect),
    read: method(rulesApi.read),
    compare: method(rulesApi.compare),
    apply: method(rulesApi.apply),
    create: method(rulesApi.create),
    close: method(rulesApi.close),
  },
  files: {
    skills: method(filesApi.skills),
    profileSkills: method(filesApi.profileSkills),
    selection: method(filesApi.selection),
    retained: method(filesApi.retained),
    review: method(filesApi.review),
    list: method(filesApi.list),
    search: method(filesApi.search),
    cancel: method(filesApi.cancel),
    pending: method(filesApi.pending),
    read: method(filesApi.read),
    draft: method(filesApi.draft),
    save: method(filesApi.save),
    editor: method(filesApi.editor),
    discard: method(filesApi.discard),
    close: method(filesApi.close),
  },
  terminal: {
    target: method(terminalApi.target),
    open: method(terminalApi.open),
    focus: method(terminalApi.focus),
    input: method(terminalApi.input),
    paste: method(terminalApi.paste),
    resize: method(terminalApi.resize),
    ack: method(terminalApi.ack),
    close: method(terminalApi.close),
    recheck: method(terminalApi.recheck),
    shortcuts: method(terminalApi.shortcuts),
    shortcut: method(terminalApi.shortcut),
    saveShortcut: method(terminalApi.saveShortcut),
    deleteShortcut: method(terminalApi.deleteShortcut),
    pending: () => call(terminalApi.pending, {}),
    onOutput(callback: (event: TerminalEvent) => void) {
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        const result = terminalEvent.safeParse(payload)
        if (result.success) callback(result.data)
      }
      ipcRenderer.on(terminalChannel, listener)
      return () => {
        ipcRenderer.off(terminalChannel, listener)
      }
    },
  },
  desktopUpdate: {
    state: () => call(updates.state, {}),
    check: () => call(updates.check, {}),
    accounts: () => call(updates.accounts, {}),
    select: method(updates.select),
    login: () => call(updates.login, {}),
    issue: () => call(updates.issue, {}),
    disconnect: () => call(updates.disconnect, {}),
    update: method(updates.update),
    onChanged(callback: (value: z.infer<typeof updateSnapshot>) => void) {
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        const parsed = updateSnapshot.safeParse(payload)
        if (parsed.success) callback(parsed.data)
      }
      ipcRenderer.on(updatesChanged, listener)
      return () => {
        ipcRenderer.off(updatesChanged, listener)
      }
    },
  },
  runtime: {
    inspect: () => call(runtimeApi.inspect, {}),
    settingsSource: method(runtimeApi.settingsSource),
    recordedSettings: method(runtimeApi.recordedSettings),
    previewSetting: method(runtimeApi.previewSetting),
    settingRecord: method(runtimeApi.settingRecord),
    select: method(runtimeApi.select),
    check: method(runtimeApi.check),
    install: method(runtimeApi.install),
    catalog: () => call(catalogApi, {}),
    recordedRoles: method(recordedRolesApi),
    agentDefinitions: method(agentDefinitionsApi),
    agentDefinitionBody: method(agentDefinitionBodyApi),
    compareAgentDefinition: method(compareAgentDefinitionApi),
    previewAgentDefinitionDelete: method(previewAgentDefinitionDeleteApi),
    closeAgentDefinitions: method(closeAgentDefinitionsApi),
  },
  changes: {
    list: method(changesApi.list),
    diff: method(changesApi.diff),
    preview: method(changesApi.preview),
  },
  checkpoint: {
    pending: method(checkpointApi.pending),
    resolve: method(checkpointApi.resolve),
    list: method(checkpointApi.list),
    preview: method(checkpointApi.preview),
    restore: method(checkpointApi.restore),
    acknowledge: method(checkpointApi.acknowledge),
  },
  notifications: {
    list: method(notificationApi.list),
    open: method(notificationApi.open),
    seen: method(notificationApi.seen),
    onChanged: subscribe("notifications:changed", noticeId),
    onOpen: subscribe("notifications:open-inbox", noticeId.nullable()),
  },
  usage: { live: method(usageApi.live), report: method(usageApi.report) },
  session: {
    list: method(sessionApi.list),
    create: method(sessionApi.create),
    open: method(sessionApi.open),
    tools: method(sessionApi.tools),
    edit: method(sessionApi.edit),
    history: method(sessionApi.history),
    draft: method(sessionApi.draft),
    status: method(sessionApi.status),
    worktree: method(sessionApi.worktree),
    onDisconnect: subscribe("session:disconnected", disconnected),
  },
  chat: {
    view: method(chatApi.view),
    choose: method(chatApi.choose),
    answer: method(chatApi.answer),
    forget: method(chatApi.forget),
    editPlan: method(chatApi.editPlan),
    review: method(chatApi.review),
    cancelReview: method(chatApi.cancelReview),
    implement: method(chatApi.implement),
    send: method(chatApi.send),
    stop: method(chatApi.stop),
    remove: method(chatApi.remove),
    resolve: method(chatApi.resolve),
    flushed: method(chatApi.flushed),
    onUpdate: subscribe("chat:update", chatUpdate),
    onFlush: subscribe("chat:flush", flushRequest),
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

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("desktop", desktop)
  const observer = new MutationObserver(() => {
    if (!document.querySelector("main") || !document.querySelector("footer.statusbar")) return
    observer.disconnect()
    requestAnimationFrame(() => requestAnimationFrame(() => ipcRenderer.send("startup:painted")))
  })
  observer.observe(document, { childList: true, subtree: true })
}

declare global {
  interface Window {
    desktop: typeof desktop
  }
}
