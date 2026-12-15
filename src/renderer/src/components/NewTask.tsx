import { useEffect } from 'react'
import { AlertTriangle, Folder, FolderOpen, FolderPlus } from 'lucide-react'
import { useStore } from '../store'
import { baseName, homeShort, isBroadDir, relTime } from '../utils'
import { Composer } from './Composer'
import { Select } from './ui'
import { TaskSetupRow } from './TaskSetup'

export function NewTask() {
  const draft = useStore((s) => s.draft)
  const projects = useStore((s) => s.projects)
  const app = useStore((s) => s.app)
  const proj = useStore((s) => s.proj)
  const patch = useStore((s) => s.patchDraft)
  const start = useStore((s) => s.startTask)
  const refreshProjects = useStore((s) => s.refreshProjects)
  const openProjectDialog = useStore((s) => s.openProjectDialog)
  const addExisting = useStore((s) => s.addExistingProject)
  const loadModels = useStore((s) => s.loadModels)

  useEffect(() => void refreshProjects(), [refreshProjects])
  useEffect(() => { if (draft.cwd) void loadModels(draft.cwd) }, [draft.cwd, loadModels])

  const nameOf = (p: string) => proj.names[p] || baseName(p)
  const items = [
    ...projects.map((p) => ({ value: p.path, label: p.name, hint: homeShort(p.path, app.home), icon: <Folder size={14} /> })),
    ...(draft.cwd && !projects.some((p) => p.path === draft.cwd) ? [{ value: draft.cwd, label: nameOf(draft.cwd), hint: homeShort(draft.cwd, app.home), icon: <Folder size={14} /> }] : []),
    ...(projects.length || draft.cwd ? [{ value: '__div', label: '', divider: true }] : []),
    { value: '__new', label: '新建项目…', hint: '在本地新建一个文件夹', icon: <FolderPlus size={14} /> },
    { value: '__pick', label: '选择已有文件夹…', hint: '把电脑上的文件夹加为项目', icon: <FolderOpen size={14} /> }
  ]
  const broad = draft.cwd && isBroadDir(draft.cwd, app.home)

  return (
    <div className="view new-view">
      <div className="topbar drag" />
      <div className="new-center">
        <h1>想让 Claude 做点什么？</h1>
        <div className="new-project">
          <span>在</span>
          <Select
            value={draft.cwd}
            tip={draft.cwd ? `选择 Claude 工作的项目文件夹；当前「${nameOf(draft.cwd)}」` : '选择工作项目，也可新建或添加已有文件夹'}
            items={items}
            width={320}
            onChange={(v) => (v === '__pick' ? void addExisting() : v === '__new' ? openProjectDialog('new') : patch({ cwd: v }))}
            render={() => (
              <>
                <Folder size={14} />
                <b>{draft.cwd ? nameOf(draft.cwd) : '选择项目'}</b>
              </>
            )}
          />
          <span>中工作</span>
        </div>
        {draft.cwd && <div className="new-path">{homeShort(draft.cwd, app.home)}</div>}
        <TaskSetupRow />
        {!draft.cwd && (
          <div className="new-cta">
            <p>Claude 需要在一个项目文件夹里工作。先新建一个，或选择电脑上已有的文件夹：</p>
            <div className="row gap">
              <button className="btn primary" onClick={() => openProjectDialog('new')}>
                <FolderPlus size={14} /> 新建项目
              </button>
              <button className="btn" onClick={() => void addExisting()}>
                <FolderOpen size={14} /> 选择已有文件夹
              </button>
            </div>
          </div>
        )}
        {broad && (
          <div className="inline-warn">
            <AlertTriangle size={14} /> 这是一个范围很大的目录。Claude 可以读取并修改其中的所有文件，建议改选具体的项目文件夹。
          </div>
        )}
        <Composer
          big
          autoFocus
          draftKey="__new"
          cwd={draft.cwd}
          mode={draft.mode}
          model={draft.model}
          effort={draft.effort}
          onEffort={(effort) => patch({ effort })}
          onMode={(mode) => patch({ mode })}
          onModel={(model) => patch({ model })}
          placeholder={draft.cwd ? '描述你的任务…  @ 引用文件，/ 使用命令，可拖入或粘贴图片、表格、文档' : '请先在上方新建或选择一个项目'}
          onSend={(text, images, files) => start({ cwd: draft.cwd, text, images, files, mode: draft.mode, model: draft.model, effort: draft.effort, setup: { dir: draft.dir, memory: draft.memory } })}
        />
        {projects.length > 0 && (
          <div className="recent">
            <div className="recent-title">
              <span>最近项目</span>
              <button className="link-btn" onClick={() => openProjectDialog('new')}>
                <FolderPlus size={13} /> 新建项目
              </button>
            </div>
            <div className="recent-list">
              {projects.slice(0, 6).map((p) => (
                <button key={p.path} className={'recent-item' + (p.path === draft.cwd ? ' on' : '')} aria-pressed={p.path === draft.cwd} data-tip={p.path === draft.cwd ? '当前新任务将在这个项目中工作' : '选择这个项目作为新任务的工作位置'} onClick={() => patch({ cwd: p.path })}>
                  <Folder size={15} />
                  <span className="recent-main">
                    <b>{p.name}</b>
                    <small>{homeShort(p.path, app.home)}</small>
                  </span>
                  <small className="recent-time">{relTime(p.lastUsed)}</small>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
