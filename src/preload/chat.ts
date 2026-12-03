import { ipcRenderer } from 'electron'
import { CHAT_CHANNELS as CH, type ChatApi } from '../shared/chat'

/** Every method has a fixed, audited channel; no arbitrary renderer IPC. */
export const chatApi: ChatApi = {
  settings: () => ipcRenderer.invoke(CH.settings),
  configure: (executable, args) => ipcRenderer.invoke(CH.configure, executable, args),
  select: (id) => ipcRenderer.invoke(CH.select, id),
  state: (id) => ipcRenderer.invoke(CH.state, id),
  start: (id) => ipcRenderer.invoke(CH.start, id),
  send: (id, text) => ipcRenderer.invoke(CH.send, id, text),
  search: (q) => ipcRenderer.invoke(CH.search, q)
}
