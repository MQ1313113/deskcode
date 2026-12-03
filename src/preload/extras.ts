import { ipcRenderer } from 'electron'
import type { ExtrasApi, ExtraServiceInput, UpdateState } from '@shared/extras'
const PREFIX = 'workbench:extras:'
const invoke = (name: string, ...args: unknown[]) => ipcRenderer.invoke(PREFIX + name, ...args)
export const extraApi: { extras: ExtrasApi } = {
  extras: {
    directories: () => invoke('directories'),
    chooseServiceDirectory: () => invoke('chooseServiceDirectory'),
    services: () => invoke('services'),
    addService: (input: ExtraServiceInput, directoryToken?: string) => invoke('addService', input, directoryToken),
    startService: (id: string) => invoke('startService', id),
    stopService: (id: string) => invoke('stopService', id),
    removeService: (id: string) => invoke('removeService', id),
    serviceLogs: (id: string) => invoke('serviceLogs', id),
    saveServiceLog: (id: string) => invoke('saveServiceLog', id),
    artifacts: (id: string) => invoke('artifacts', id),
    previewArtifact: (id: string, path: string) => invoke('previewArtifact', id, path),
    pickFile: () => invoke('pickFile'),
    refreshFile: (token: string) => invoke('refreshFile', token),
    saveFileAs: (token: string) => invoke('saveFileAs', token),
    releaseFile: (token: string) => invoke('releaseFile', token),
    openPdf: (token: string) => invoke('openPdf', token),
    updateState: () => invoke('updateState'),
    checkUpdate: () => invoke('checkUpdate'),
    downloadUpdate: () => invoke('downloadUpdate'),
    cancelUpdate: () => invoke('cancelUpdate'),
    installUpdate: () => invoke('installUpdate'),
    openReleasePage: () => invoke('openReleasePage'),
    onUpdate: (callback: (state: UpdateState) => void) => {
      const handler = (_event: unknown, state: UpdateState) => callback(state)
      ipcRenderer.on(PREFIX + 'updateState', handler)
      return () => ipcRenderer.removeListener(PREFIX + 'updateState', handler)
    }
  }
}
