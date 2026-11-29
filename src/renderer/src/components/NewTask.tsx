import { useEffect } from 'react'
import { AlertTriangle, Folder, FolderOpen } from 'lucide-react'
import { api } from '../api'
import { useStore } from '../store'
import { baseName, homeShort, isBroadDir, relTime } from '../utils'
import { Composer } from './Composer'
import { Select } from './ui'

export function NewTask() {
  const { draft, projects, app } = useStore()
  const patch = useStore((s) => s.patchDraft)
  const start = useStore((s) => s.startTask)
  const refreshProjects = useStore((s) => s.refreshProjects)

  useEffect(() => void refreshProjects(), [refreshProjects])

  const pick = async () => {
    const p = await api.projects.pick()
    if (p) patch({ cwd: p })
  }
  const items = [
    ...projects.map((p) => ({ value: p.path, label: p.name, hint: homeShort(p.path, app.home), icon: <Folder size={14} /> })),
    ...(draft.cwd && !projects.some((p) => p.path === draft.cwd) ? [{ value: draft.cwd, label: baseName(draft.cwd), hint: homeShort(draft.cwd, app.home), icon: <Folder size={14} /> }] : []),
    ...(projects.length || draft.cwd ? [{ value: '__div', label: '', divider: true }] : []),
    { value: '__pick', label: '选择其他文件夹…', icon: <FolderOpen size={14} /> }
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
            items={items}
            width={320}
            onChange={(v) => (v === '__pick' ? void pick() : patch({ cwd: v }))}
            render={() => (
              <>
                <Folder size={14} />
                <b>{draft.cwd ? baseName(draft.cwd) : '选择工作目录'}</b>
              </>
            )}
          />
          <span>中工作</span>
        </div>
        {draft.cwd && <div className="new-path">{homeShort(draft.cwd, app.home)}</div>}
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
          onMode={(mode) => patch({ mode })}
          onModel={(model) => patch({ model })}
          placeholder={draft.cwd ? '描述你的任务…  @ 引用文件，/ 使用命令，可拖入或粘贴图片、表格、文档' : '请先在上方选择工作目录'}
          onSend={(text, images, files) => void start({ cwd: draft.cwd, text, images, files, mode: draft.mode, model: draft.model })}
        />
        {projects.length > 0 && (
          <div className="recent">
            <div className="recent-title">最近项目</div>
            <div className="recent-list">
              {projects.slice(0, 6).map((p) => (
                <button key={p.path} className={'recent-item' + (p.path === draft.cwd ? ' on' : '')} onClick={() => patch({ cwd: p.path })}>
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
