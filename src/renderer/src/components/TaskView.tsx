import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, Brain, FolderOpen, GitBranch, GitFork, ListChecks, PanelRight, Paperclip, ScrollText, Server, SquareTerminal, FilePen } from 'lucide-react'
import { collectFileChanges } from '@shared/timeline'
import { isLive } from '@shared/services'
import { api } from '../api'
import { EMPTY_ITEMS, projectServices, selectActiveTask, useStore } from '../store'
import { baseName, cx, homeShort } from '../utils'
import { clearHighlight, collectRanges, setHighlight, tokensOf } from '../highlight'
import { LostBanner, PendingCards } from './Cards'
import { Composer } from './Composer'
import { MdCtx } from './Markdown'
import { PreviewPane } from './Preview'
import { RightPanel } from './RightPanel'
import { FindBar } from './SearchPalette'
import { ServicePills } from './Services'
import { TimelineList } from './Timeline'
import { Spinner } from './ui'
import { MEM_SHORT } from './TaskSetup'

const STATE_LABEL: Record<string, string> = { idle: '空闲', running: '运行中', waiting: '等待你确认', error: '出错' }

/** 搜索跳转：按消息 id 找，找不到再按文字找 */
function findTarget(root: HTMLElement, id: string | undefined, kind: string, q: string): HTMLElement | null {
  if (id) {
    const esc = CSS.escape(id)
    const el = root.querySelector<HTMLElement>(`[data-tid="${esc}"]`) ?? (id.includes(':') ? null : root.querySelector<HTMLElement>(`[data-tid^="${esc}:"]`))
    if (el) return el
  }
  const toks = tokensOf(q)
  if (!toks.length) return null
  const sel = kind === 'u' ? '.msg-user' : kind === 'a' ? '.msg-ai' : kind === 'c' || kind === 'f' ? '.tool' : '[data-tid]'
  for (const el of root.querySelectorAll<HTMLElement>(sel)) {
    const t = (el.textContent ?? '').toLowerCase()
    if (toks.every((x) => t.includes(x))) return el
  }
  return null
}

export function TaskView() {
  const task = useStore(selectActiveTask)
  const items = useStore((s) => (task ? (s.timelines[task.id] ?? EMPTY_ITEMS) : EMPTY_ITEMS))
  const loading = useStore((s) => (task ? !!s.loadingHistory[task.id] : false))
  const rightOpen = useStore((s) => s.rightOpen)
  const rightTab = useStore((s) => s.rightTab)
  const toggleRight = useStore((s) => s.toggleRight)
  const git = useStore((s) => (task ? s.git[task.cwd] : null))
  const app = useStore((s) => s.app)
  const info = useStore((s) => (task ? s.info[task.id] : undefined))
  const send = useStore((s) => s.sendMessage)
  const interrupt = useStore((s) => s.interrupt)
  const setMode = useStore((s) => s.setMode)
  const setModel = useStore((s) => s.setModel)
  const modeChanging = useStore((s) => task ? !!s.modeChanging[task.id] : false)
  const refresh = useStore((s) => s.refreshTasks)
  const openMemory = useStore((s) => s.openMemory)
  const nPending = useStore((s) => s.perms.filter((p) => p.taskId === task?.id).length)
  const preview = useStore((s) => (task && s.preview?.taskId === task.id ? s.preview : null))
  const findOpen = useStore((s) => s.findOpen)
  const jump = useStore((s) => s.jump)
  const openPreview = useStore((s) => s.openPreview)
  const nFiles = useStore((s) => (task ? new Set((s.outputs[task.id] ?? []).map((o) => o.path)).size : 0))
  const services = useStore((s) => s.services)
  const svcCrashed = task ? projectServices(services, task.cwd).some((v) => v.run.status === 'crashed') : false
  const nSvc = task ? projectServices(services, task.cwd).filter((v) => isLive(v.run.status)).length : 0

  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')

  // 切换任务：回到底部
  useLayoutEffect(() => {
    stick.current = true
    setShowJump(false)
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [task?.id, loading])

  // 内容更新：若用户停留在底部则跟随
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [items, nPending])

  useEffect(() => {
    setEditing(false)
  }, [task?.id])

  // 历史搜索跳转：滚动到目标消息并高亮关键词
  useEffect(() => {
    if (!jump || !task || jump.taskId !== task.id || loading || !items.length) return
    let tries = 0
    let timer: ReturnType<typeof setTimeout>
    const run = () => {
      const root = scroller.current
      if (!root) return
      const el = jump.kind === 'task' ? null : findTarget(root, jump.id, jump.kind, jump.q)
      if (!el) {
        if (jump.kind !== 'task' && tries++ < 8) return void (timer = setTimeout(run, 150))
        if (jump.kind !== 'task') useStore.getState().toast('没在这个会话里找到这条内容，可能已被压缩')
        useStore.setState({ jump: null })
        return
      }
      stick.current = false
      setShowJump(true)
      el.scrollIntoView({ block: 'center' })
      el.classList.remove('flash')
      void el.offsetWidth
      el.classList.add('flash')
      setHighlight('dc-hit', collectRanges(el, tokensOf(jump.q), 200))
      setTimeout(() => el.classList.remove('flash'), 2000)
      setTimeout(() => clearHighlight('dc-hit'), 8000)
      useStore.setState({ jump: null })
    }
    timer = setTimeout(run, 80)
    return () => clearTimeout(timer)
  }, [jump, task, loading, items])

  if (!task) return null
  const nChanges = collectFileChanges(items).length
  const running = task.state === 'running' || task.state === 'waiting'
  const last = items[items.length - 1]
  const showWorking = task.state === 'running' && !(last?.kind === 'text' && last.streaming)

  return (
    <div className="view task-view">
      <div className="task-main">
        <div className="topbar drag">
          <div className="top-left">
            {editing ? (
              <input
                autoFocus
                className="title-input"
                value={title}
                aria-label="任务名称"
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => setEditing(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setEditing(false)
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    const v = title.trim()
                    setEditing(false)
                    if (v && v !== task.title) void api.tasks.rename(task.id, v).then(refresh)
                  }
                }}
              />
            ) : (
              <h2 className="task-h" data-tip="双击或按 Enter 重命名任务" role="button" tabIndex={0} onDoubleClick={() => (setTitle(task.title), setEditing(true))} onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  setTitle(task.title)
                  setEditing(true)
                }
              }}>
                {task.title}
              </h2>
            )}
            <span className={cx('state-chip', task.state)}>
              {task.state === 'running' && <Spinner size={11} />}
              {STATE_LABEL[task.state]}
            </span>
          </div>
          <div className="top-right">
            <button className="chip ghost" onClick={() => void api.projects.reveal(task.cwd)} data-tip="在文件管理器中打开工作文件夹">
              {task.dirMode === 'worktree' ? <GitFork size={13} /> : <FolderOpen size={13} />} <span title={`工作文件夹：${task.cwd}${task.dirMode === 'worktree' ? '（独立的 Git 副本）' : task.dirMode === 'folder' ? '（这个任务的专属文件夹）' : ''}`}>{baseName(task.cwd)}</span>
            </button>
            <button className="chip ghost" onClick={() => openMemory(task.id)} data-tip="查看、修改或清空 Claude 记忆">
              <Brain size={13} /> 记忆：{MEM_SHORT[task.memory ?? 'project']}
            </button>
            {git && (
              <span className="chip ghost static" title={`${git.dirty} 个未提交改动`}>
                <GitBranch size={13} /> {git.branch}
                {git.dirty > 0 && <i className="dirty">{git.dirty}</i>}
              </span>
            )}
            <button className="icon-btn" data-tip="复制终端续聊命令" aria-label="复制终端续聊命令" onClick={() => void api.tasks.copyResume(task.id).then(r => useStore.getState().toast(`已复制续聊命令，请在这个目录的终端粘贴：${r.cwd}`)).catch(() => useStore.getState().toast('此任务还没有可续聊的本机会话。'))}>
              <SquareTerminal size={16} />
            </button>
            <button className={cx('icon-btn', rightOpen && !preview && rightTab === 'services' && 'on')} data-tip={rightOpen && !preview && rightTab === 'services' ? '收起服务面板' : '查看服务输出与启停工具'} aria-label={rightOpen && !preview && rightTab === 'services' ? '收起服务面板' : '打开服务面板'} onClick={() => toggleRight('services')}>
              <Server size={16} />
              {(nSvc > 0 || svcCrashed) && <i className={cx('mini-badge', svcCrashed ? 'bad' : 'live')}>{svcCrashed ? '!' : nSvc}</i>}
            </button>
            <button className={cx('icon-btn', rightOpen && !preview && rightTab === 'changes' && 'on')} data-tip={rightOpen && !preview && rightTab === 'changes' ? '收起文件改动面板' : '查看本任务的文件改动'} aria-label={rightOpen && !preview && rightTab === 'changes' ? '收起文件改动面板' : '打开文件改动面板'} onClick={() => toggleRight('changes')}>
              <FilePen size={16} />
              {nChanges > 0 && <i className="mini-badge">{nChanges}</i>}
            </button>
            <button className={cx('icon-btn', rightOpen && !preview && rightTab === 'files' && 'on')} data-tip={rightOpen && !preview && rightTab === 'files' ? '收起任务文件列表' : '查看产出、修改或展示过的文件'} aria-label={rightOpen && !preview && rightTab === 'files' ? '收起任务文件列表' : '打开任务文件列表'} onClick={() => toggleRight('files')}>
              <Paperclip size={16} />
              {nFiles > 0 && <i className="mini-badge">{nFiles}</i>}
            </button>
            <button className="icon-btn" data-tip={rightOpen && !preview && rightTab === 'plan' ? '收起任务进度' : '查看任务清单与完成进度'} aria-label={rightOpen && !preview && rightTab === 'plan' ? '收起任务进度' : '查看任务进度'} onClick={() => toggleRight('plan')}>
              <ListChecks size={16} />
            </button>
            <button className="icon-btn" data-tip={rightOpen && !preview && rightTab === 'activity' ? '收起任务操作记录' : '查看当前任务的操作记录'} aria-label={rightOpen && !preview && rightTab === 'activity' ? '收起任务操作记录' : '查看任务操作记录'} onClick={() => toggleRight('activity')}>
              <ScrollText size={16} />
            </button>
            <button className={cx('icon-btn', (rightOpen || !!preview) && 'on')} data-tip={rightOpen || preview ? '收起右侧面板或预览' : '展开右侧面板'} aria-label={rightOpen || preview ? '收起右侧面板或预览' : '展开右侧面板'} onClick={() => toggleRight()}>
              <PanelRight size={16} />
            </button>
          </div>
        </div>

        <div className="scroll-wrap">
          {findOpen && <FindBar scroller={scroller} deps={items} />}
          <div
            className="scroller"
            ref={scroller}
            onScroll={(e) => {
              const el = e.currentTarget
              const near = el.scrollHeight - el.scrollTop - el.clientHeight < 90
              stick.current = near
              setShowJump(!near)
            }}
          >
            <div className="column">
              {loading && (
                <div className="loading-hist">
                  <Spinner size={16} /> 正在载入历史记录…
                </div>
              )}
              {!loading && items.length === 0 && <div className="panel-empty">这个会话还没有可显示的内容</div>}
              <MdCtx.Provider value={{ base: task.cwd, home: app.home, openFile: (p) => openPreview(p, { taskId: task.id }) }}>
                <TimelineList items={items} cwd={task.cwd} taskId={task.id} />
              </MdCtx.Provider>
              {showWorking && (
                <div className="working">
                  <span className="dots"><i /><i /><i /></span> Claude 正在工作…
                </div>
              )}
              {task.source === 'terminal' && items.length > 0 && !running && <div className="hint-line">这是在终端中创建的会话 · 在下方继续对话会沿用同一份历史</div>}
            </div>
          </div>
        </div>
        {showJump && (
          <button className="jump" onClick={() => { const el = scroller.current; if (el) { el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); stick.current = true } }}>
            <ArrowDown size={14} /> 回到底部
          </button>
        )}

        <div className="dock">
          <div className="column">
            <ServicePills cwd={task.cwd} />
            <PendingCards key={task.id} taskId={task.id} cwd={task.cwd} />
            {task.lostPerm && nPending === 0 && <LostBanner key={task.id} taskId={task.id} lost={task.lostPerm} />}
            <Composer
              key={task.id}
              draftKey={task.id}
              cwd={task.cwd}
              mode={task.permissionMode}
              fullAccessConfirmed={task.fullAccessConfirmed}
              permissionBusy={modeChanging}
              model={task.model}
              running={running}
              autoFocus
              onMode={(m) => void setMode(m, task.id)}
              onModel={(m) => void setModel(m)}
              onSend={(text, images, files, signal) => send(text, images, files, task.id, signal)}
              onStop={() => void interrupt()}
              placeholder={running ? 'Claude 正在工作，你可以继续补充要求…' : '继续对话…  @ 引用文件，/ 使用命令'}
            />
            <div className="dock-meta">
              <span title={task.cwd}>{homeShort(task.cwd, app.home)}</span>
              {task.workDirFrom && <span title={`整理前这个任务在 ${task.workDirFrom} 里工作，以前做的文件还在那里`}>· 以前的文件在 {baseName(task.workDirFrom)}</span>}
              {info?.model && <span>· {info.model}</span>}
              <span className="sid" title="会话 ID（终端可用 claude --resume 恢复）">· {task.id.slice(0, 8)}</span>
            </div>
          </div>
        </div>
      </div>
      {preview ? <PreviewPane taskId={task.id} cwd={task.cwd} items={items} /> : rightOpen && <RightPanel taskId={task.id} items={items} cwd={task.cwd} />}
    </div>
  )
}
