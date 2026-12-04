import { contextBridge, ipcRenderer } from 'electron'
import { WORKBENCH_CHANNELS as CH, type TerminalExit, type TerminalOutput, type WorkbenchApi } from '../shared/terminal'
import { extraApi } from './extras'
import { chatApi } from './chat'

function subscribe<T>(channel: string, cb: (event: T) => void): () => void {
  if (typeof cb !== 'function') throw new TypeError('事件订阅需要回调函数。')
  // Electron's event and sender are never leaked into the untrusted renderer.
  const handler = (_event: unknown, payload: T) => cb(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const core: WorkbenchApi = {
  list: () => ipcRenderer.invoke(CH.list),
  addProject: () => ipcRenderer.invoke(CH.addProject),
  pickDirectoryImport: () => ipcRenderer.invoke(CH.pickDirectoryImport),
  confirmDirectoryImport: (token, picks) => ipcRenderer.invoke(CH.confirmDirectoryImport, token, picks),
  cancelDirectoryImport: (token) => ipcRenderer.invoke(CH.cancelDirectoryImport, token),
  newTask: (projectId, title, isolated) => ipcRenderer.invoke(CH.newTask, projectId, title, isolated),
  open: (id, cols, rows) => ipcRenderer.invoke(CH.open, id, cols, rows),
  input: (id, data) => ipcRenderer.invoke(CH.input, id, data),
  resize: (id, cols, rows) => ipcRenderer.invoke(CH.resize, id, cols, rows),
  stop: (id) => ipcRenderer.invoke(CH.stop, id),
  restart: (id, cols, rows) => ipcRenderer.invoke(CH.restart, id, cols, rows),
  onOutput: (cb) => subscribe<TerminalOutput>(CH.output, cb),
  onExit: (cb) => subscribe<TerminalExit>(CH.exit, cb),
  reveal: (id) => ipcRenderer.invoke(CH.reveal, id),
  openFile: (id) => ipcRenderer.invoke(CH.openFile, id),
  renameTask: (id, title) => ipcRenderer.invoke(CH.renameTask, id, title),
  removeTask: (id) => ipcRenderer.invoke(CH.removeTask, id),
  removeProject: (id) => ipcRenderer.invoke(CH.removeProject, id)
}

// Extras may add capabilities, but cannot replace the audited core terminal methods.
const desk = { ...extraApi, ...core, chat: chatApi }
contextBridge.exposeInMainWorld('desk', desk)
export type DeskApi = typeof desk
