import { useEffect } from 'react'
import { useStore } from './store'
import { api } from './api'
import { Sidebar } from './components/Sidebar'
import { NewTask } from './components/NewTask'
import { TaskView } from './components/TaskView'
import { Inbox, OpLogView } from './components/Pages'
import { AlertBanner, EnvWizard, SettingsDialog, TrustDialog } from './components/Dialogs'
import { Toast } from './components/ui'
import { UpdateBanner, UpdateDialog } from './components/Update'

export default function App() {
  const ready = useStore((s) => s.ready)
  const view = useStore((s) => s.view)
  const envOpen = useStore((s) => s.envOpen)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const updateOpen = useStore((s) => s.updateOpen)
  const toast = useStore((s) => s.toastMsg)
  const init = useStore((s) => s.init)

  useEffect(() => {
    void init()
  }, [init])

  // 键盘快捷键：Cmd/Ctrl+N 新任务，Cmd/Ctrl+, 设置
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === 'n') (e.preventDefault(), useStore.getState().openNew())
      if (mod && e.key === ',') (e.preventDefault(), useStore.setState({ settingsOpen: true }))
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  // 窗口重新获得焦点时清除当前任务的未读
  useEffect(() => {
    const h = () => {
      const s = useStore.getState()
      if (s.view === 'task' && s.activeId) void api.ui.setActiveTask(s.activeId)
      void s.refreshTasks()
    }
    window.addEventListener('focus', h)
    return () => window.removeEventListener('focus', h)
  }, [])

  if (!ready) return <div className="boot" />

  return (
    <div className="app">
      <Sidebar />
      <main className="main">
        <AlertBanner />
        <UpdateBanner />
        {view === 'new' && <NewTask />}
        {view === 'task' && <TaskView />}
        {view === 'inbox' && <Inbox />}
        {view === 'oplog' && <OpLogView />}
      </main>
      {envOpen && <EnvWizard />}
      {settingsOpen && <SettingsDialog />}
      {updateOpen && <UpdateDialog />}
      <TrustDialog />
      <Toast msg={toast} />
    </div>
  )
}
