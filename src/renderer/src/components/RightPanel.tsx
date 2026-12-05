import { useEffect, useMemo, useState } from 'react'
import { Check, ChevronRight, X } from 'lucide-react'
import { collectFileChanges, latestTodos, type TItem } from '@shared/timeline'
import type { OpLogEntry } from '@shared/types'
import { api } from '../api'
import { useStore, type RightTab } from '../store'
import { actionLabel, cx, fmtTime, shortPath } from '../utils'
import { DiffView, diffStat } from './Markdown'
import { Spinner } from './ui'
import { FilesTab } from './Files'
import { ServicesTab } from './Services'
import { projectServices } from '../store'
import { isLive } from '@shared/services'

function Changes({ items, cwd }: { items: TItem[]; cwd: string }) {
  const changes = useMemo(() => collectFileChanges(items), [items])
  const [open, setOpen] = useState<Record<string, boolean>>({})
  if (!changes.length) return <div className="panel-empty">本任务还没有修改文件。<br />Claude 编辑或写入文件后，改动会汇总在这里。</div>
  let add = 0
  let del = 0
  const rows = changes.map((c) => {
    const st = c.edits.reduce((a, e) => { const s = diffStat(e.old, e.new); return { add: a.add + s.add, del: a.del + s.del } }, { add: 0, del: 0 })
    add += st.add
    del += st.del
    return { c, st }
  })
  return (
    <div className="changes">
      <div className="changes-sum">
        {changes.length} 个文件 <i className="a">+{add}</i> <i className="d">-{del}</i>
      </div>
      {rows.map(({ c, st }) => (
        <div className="change" key={c.path}>
          <button className="change-head" data-tip={open[c.path] ? '收起此文件的改动' : '展开此文件的改动'} aria-expanded={!!open[c.path]} onClick={() => setOpen((o) => ({ ...o, [c.path]: !o[c.path] }))}>
            <ChevronRight size={13} className={cx('tool-caret', open[c.path] && 'rot')} />
            <span className="change-path" title={c.path}>{shortPath(c.path, cwd)}</span>
            {c.isNew && <span className="tag new">新</span>}
            <span className="tool-stat"><i className="a">+{st.add}</i><i className="d">-{st.del}</i></span>
          </button>
          {open[c.path] && c.edits.map((e, i) => <DiffView key={i} oldText={e.old} newText={e.new} limit={60} />)}
        </div>
      ))}
    </div>
  )
}

function Plan({ items }: { items: TItem[] }) {
  const todos = useMemo(() => latestTodos(items), [items])
  if (!todos || !todos.length) return <div className="panel-empty">Claude 制定任务清单后，进度会显示在这里。</div>
  const done = todos.filter((t) => t.status === 'completed').length
  return (
    <div className="plan-list">
      <div className="plan-prog">
        <div className="bar"><span style={{ width: `${(done / todos.length) * 100}%` }} /></div>
        <small>{done}/{todos.length} 已完成</small>
      </div>
      <ul className="todos">
        {todos.map((t, i) => (
          <li key={i} className={t.status}>
            <span className="todo-box">{t.status === 'completed' ? <Check size={11} /> : t.status === 'in_progress' ? <Spinner size={11} /> : null}</span>
            <span>{t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function ActivityList({ entries }: { entries: OpLogEntry[] }) {
  if (!entries.length) return <div className="panel-empty">暂无记录</div>
  return (
    <div className="activity">
      {entries.map((e) => (
        <div className="act" key={e.id}>
          <span className={cx('actor', e.actor)}>{e.actor === 'user' ? '我' : e.actor === 'agent' ? 'Claude' : '系统'}</span>
          <div className="act-main">
            <div className="act-top">
              <b>{actionLabel(e.action)}</b>
              <small>{fmtTime(e.ts).slice(5, 19)}</small>
            </div>
            {e.detail && <div className="act-detail">{e.detail}</div>}
          </div>
        </div>
      ))}
    </div>
  )
}

function Activity({ taskId }: { taskId: string }) {
  const [list, setList] = useState<OpLogEntry[]>([])
  useEffect(() => {
    let alive = true
    void api.oplog.list({ taskId, limit: 200 }).then((r) => alive && setList(r))
    const off = api.on('oplog:new', (e) => {
      if (e.taskId === taskId) setList((l) => [e, ...l].slice(0, 300))
    })
    return () => {
      alive = false
      off()
    }
  }, [taskId])
  return <ActivityList entries={list} />
}

export function RightPanel({ taskId, items, cwd }: { taskId: string; items: TItem[]; cwd: string }) {
  const tab = useStore((s) => s.rightTab)
  const toggle = useStore((s) => s.toggleRight)
  const nChanges = useMemo(() => collectFileChanges(items).length, [items])
  const services = useStore((s) => s.services)
  const nSvc = useMemo(() => projectServices(services, cwd).filter((v) => isLive(v.run.status)).length, [services, cwd])
  const tabs: { id: RightTab; label: string; n?: number }[] = [
    { id: 'services', label: '服务', n: nSvc },
    { id: 'changes', label: '改动', n: nChanges },
    { id: 'files', label: '文件' },
    { id: 'plan', label: '进度' },
    { id: 'activity', label: '记录' }
  ]
  return (
    <aside className={cx('right-panel', tab === 'services' && 'wide')}>
      <div className="right-head">
        <div className="tabs">
          {tabs.map((t) => (
            <button key={t.id} className={cx(tab === t.id && 'on')} onClick={() => useStore.setState({ rightTab: t.id })}>
              {t.label}
              {!!t.n && <i>{t.n}</i>}
            </button>
          ))}
        </div>
        <button className="icon-btn" onClick={() => toggle()} data-tip="收起右侧面板" aria-label="收起右侧面板">
          <X size={15} />
        </button>
      </div>
      <div className={cx('right-body', tab === 'services' && 'fill')}>
        {tab === 'services' && <ServicesTab taskId={taskId} cwd={cwd} />}
        {tab === 'changes' && <Changes items={items} cwd={cwd} />}
        {tab === 'files' && <FilesTab taskId={taskId} items={items} cwd={cwd} />}
        {tab === 'plan' && <Plan items={items} />}
        {tab === 'activity' && <Activity taskId={taskId} />}
      </div>
    </aside>
  )
}
