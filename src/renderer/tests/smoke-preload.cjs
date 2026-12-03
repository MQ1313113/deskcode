const { contextBridge, ipcRenderer } = require('electron')
const invoke = (name, ...args) => ipcRenderer.invoke(`smoke:${name}`, ...args)
const on = (channel, cb) => {
  const handler = (_event, data) => cb(data)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}
contextBridge.exposeInMainWorld('desk', {
  list: () => invoke('list'), addProject: () => invoke('addProject'),
  newTask: (projectId, title, isolated) => invoke('newTask', projectId, title, isolated),
  renameTask: (id, title) => invoke('renameTask', id, title),
  removeTask: id => invoke('removeTask', id), removeProject: id => invoke('removeProject', id),
  open: (id, cols, rows) => invoke('open', id, cols, rows),
  input: (id, data) => invoke('input', id, data), resize: (id, cols, rows) => invoke('resize', id, cols, rows),
  stop: id => invoke('stop', id), restart: (id, cols, rows) => invoke('restart', id, cols, rows),
  reveal: id => invoke('reveal', id), openFile: id => invoke('openFile', id),
  onOutput: cb => on('smoke:output', cb), onExit: cb => on('smoke:exit', cb),
  extras: {
    updateState: () => invoke('updateState'), onUpdate: cb => on('smoke:update', cb),
    services: () => invoke('services'), serviceLogs: () => Promise.resolve('')
  }
})
