import { ipcRenderer } from 'electron'
import { CHAT_CHANNELS as CH, type ChatApi } from '../shared/chat'

/** Every method has a fixed, audited channel; no arbitrary renderer IPC. */
export const chatApi: ChatApi = {
  detect: () => ipcRenderer.invoke(CH.detect),
  quickTask: (title) => ipcRenderer.invoke(CH.quickTask, title),
  submit: (id, text) => ipcRenderer.invoke(CH.submit, id, text),
  decide: (id, requestId, allow) => ipcRenderer.invoke(CH.decide, id, requestId, allow),
  login: (id) => ipcRenderer.invoke(CH.login, id),
  cancelLogin: (id) => ipcRenderer.invoke(CH.cancelLogin, id),
  attention: () => ipcRenderer.invoke(CH.attention),
  settings: () => ipcRenderer.invoke(CH.settings),
  configure: (executable, args) => ipcRenderer.invoke(CH.configure, executable, args),
  select: (id) => ipcRenderer.invoke(CH.select, id),
  state: (id) => ipcRenderer.invoke(CH.state, id),
  start: (id) => ipcRenderer.invoke(CH.start, id),
  send: (id, text) => ipcRenderer.invoke(CH.send, id, text),
  search: (q) => ipcRenderer.invoke(CH.search, q)
}
