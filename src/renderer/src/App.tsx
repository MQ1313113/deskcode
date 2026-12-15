import { useEffect } from 'react'
import { useStore } from './store'
import { api } from './api'
import { Sidebar } from './components/Sidebar'
import { NewTask } from './components/NewTask'
import { TaskView } from './components/TaskView'
import { Inbox, OpLogView } from './components/Pages'
import { AlertBanner, EnvWizard, SettingsDialog, TrustDialog } from './components/Dialogs'
import { Toast } from './components/ui'
import { TooltipLayer } from './components/TooltipLayer'
import { ChangelogDialog, UpdateBanner, UpdateDialog } from './components/Update'
import { SearchPalette } from './components/SearchPalette'
import { DetectDialog, ServiceEditDialog } from './components/Services'
import { ProjectDialog } from './components/ProjectDialog'
import { MemoryPanel, OrganizeDialog, ProjectPrefsDialog } from './components/TaskSetup'
import { RecoveryDialog } from './components/SessionControls'

// 每次打开编辑对话框都是一个新对象：用它给对话框分配 key，保证表单状态按次重置
const editKeys = new WeakMap<object, number>()
let editSeq = 0
const keyOf = (o: object) => {
  let k = editKeys.get(o)
  if (k === undefined) editKeys.set(o, (k = ++editSeq))
  return k
}

export default function App() {
  const ready = useStore((s) => s.ready)
  const view = useStore((s) => s.view)
  const envOpen = useStore((s) => s.envOpen)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const updateOpen = useStore((s) => s.updateOpen)
  const paletteOpen = useStore((s) => s.paletteOpen)
  const changelogOpen = useStore((s) => s.changelogOpen)
  const svcEdit = useStore((s) => s.svcEdit)
  const svcDetect = useStore((s) => s.svcDetect)
  const projectDialog = useStore((s) => s.projectDialog)
  const toast = useStore((s) => s.toastMsg)
  const recoverPrompt = useStore((s) => s.recoverPrompt)
  const init = useStore((s) => s.init)

  useEffect(() => {
    void init()
  }, [init])

  // 键盘快捷键：Cmd/Ctrl+N 新任务，Cmd/Ctrl+Shift+N 新建项目，Cmd/Ctrl+, 设置，Cmd/Ctrl+K 搜索历史，Cmd/Ctrl+F 在对话中查找
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (!mod || e.altKey) return
      const k = e.key.toLowerCase()
      const s = useStore.getState()
      if (k === 'n' && !e.shiftKey) (e.preventDefault(), s.openNew())
      else if (k === 'n' && e.shiftKey) (e.preventDefault(), s.openProjectDialog())
      else if (e.key === ',') (e.preventDefault(), s.openSettings())
      else if (k === 'k' && !e.shiftKey) (e.preventDefault(), s.paletteOpen ? useStore.setState({ paletteOpen: false }) : s.openSearch())
      else if (k === 'f' && !e.shiftKey && s.view === 'task') {
        e.preventDefault()
        if (s.findOpen) window.dispatchEvent(new Event('dc:find-focus'))
        else useStore.setState({ findOpen: true })
      }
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
      void s.refreshProjects()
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
      {changelogOpen && <ChangelogDialog />}
      {paletteOpen && <SearchPalette />}
      {svcEdit && <ServiceEditDialog key={keyOf(svcEdit)} />}
      {svcDetect && <DetectDialog key={svcDetect} />}
      {projectDialog && <ProjectDialog key={keyOf(projectDialog)} />}
      <MemoryPanel />
      <ProjectPrefsDialog />
      <OrganizeDialog />
      <TrustDialog />
      {recoverPrompt && <RecoveryDialog key={keyOf(recoverPrompt)} />}
      <Toast msg={toast} />
      <TooltipLayer />
    </div>
  )
}
