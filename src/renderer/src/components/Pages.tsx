import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Bell, CheckCheck, CircleCheck, CircleX, Download, MessageCircleQuestion, RefreshCw, Server, ShieldAlert, Sparkles, Trash2 } from 'lucide-react'
import type { AppNotification, OpLogEntry } from '@shared/types'
import { api } from '../api'
import { useStore } from '../store'
import { actionLabel, ago, cx, fmtTime } from '../utils'
import { Segmented } from './ui'

const KIND: Record<AppNotification['kind'], { icon: React.ReactNode; label: string }> = {
  approval: { icon: <ShieldAlert size={16} />, label: '待确认' },
  question: { icon: <MessageCircleQuestion size={16} />, label: '待回答' },
  done: { icon: <CircleCheck size={16} />, label: '已完成' },
  error: { icon: <CircleX size={16} />, label: '出错' },
  system: { icon: <Bell size={16} />, label: '系统' },
  service: { icon: <Server size={16} />, label: '服务' }
}

function RemoveNotification({ notification: n }: { notification: AppNotification }) {
  const remove = useStore((s) => s.removeNotif)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const inFlight = useRef(false)
  const descriptionId = useId()
  const approval = n.level === 'strong' && !n.handled && (n.kind === 'approval' || n.kind === 'question')

  useEffect(() => {
    if (confirming) cancelButton.current?.focus()
  }, [confirming])

  const cancel = () => {
    if (inFlight.current) return
    setConfirming(false)
    setError(false)
    requestAnimationFrame(() => trigger.current?.focus())
  }
  const confirm = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(false)
    const list = trigger.current?.closest<HTMLElement>('.notif-list')
    const buttons = list ? Array.from(list.querySelectorAll<HTMLButtonElement>('.notif-remove-trigger')) : []
    const index = buttons.indexOf(trigger.current!)
    const removed = await remove(n.id)
    if (removed) {
      requestAnimationFrame(() => {
        // 删除当前行后让键盘留在列表里；不抢走用户已移到别处的焦点。
        if (document.activeElement !== document.body) return
        const next = list?.querySelectorAll<HTMLButtonElement>('.notif-remove-trigger')
        const target = next?.[Math.min(index, next.length - 1)] ?? list
        target?.focus()
      })
      return
    }
    inFlight.current = false
    setBusy(false)
    setError(true)
  }

  return (
    <div className="notif-remove" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => {
      e.stopPropagation()
      if (e.key === 'Escape' && confirming) {
        e.preventDefault()
        cancel()
      }
    }}>
      <button
        ref={trigger}
        type="button"
        className="btn sm ghost notif-remove-trigger"
        aria-label={`删除站内信：${n.title}`}
        aria-expanded={confirming}
        aria-controls={confirming ? descriptionId : undefined}
        disabled={busy}
        hidden={confirming}
        onClick={() => setConfirming(true)}
      ><Trash2 size={13} aria-hidden="true" /> 删除</button>
      {confirming && (
        <div className="notif-remove-confirm" role="group" aria-describedby={descriptionId} aria-busy={busy}>
          <span id={descriptionId} className="notif-remove-note">
            {approval
              ? '仅删除这条提醒，不批准、拒绝或停止任务；待审批 / 待回答事项仍可在任务中处理。'
              : '仅删除这条提醒，不影响任务或服务，也不会删除其他通知。'}
          </span>
          <div className="notif-remove-buttons">
            <button type="button" className="btn sm danger" disabled={busy} onClick={() => void confirm()}>{busy ? '删除中…' : '确认删除'}</button>
            <button ref={cancelButton} type="button" className="btn sm ghost" disabled={busy} onClick={cancel}>取消</button>
          </div>
          {error && <span className="notif-remove-error" role="alert">删除失败，消息已保留，请重试。</span>}
        </div>
      )}
    </div>
  )
}

export function Inbox() {
  const notifs = useStore((s) => s.notifs)
  const tasks = useStore((s) => s.tasks)
  const openTask = useStore((s) => s.openTask)
  const markRead = useStore((s) => s.markNotifRead)
  const services = useStore((s) => s.services)
  const askClaude = useStore((s) => s.askClaudeAboutService)
  const [tab, setTab] = useState<'all' | 'todo' | 'unread'>('all')

  const list = useMemo(() => {
    const l = notifs.slice().sort((a, b) => b.ts - a.ts)
    if (tab === 'todo') return l.filter((n) => n.level === 'strong' && !n.handled)
    if (tab === 'unread') return l.filter((n) => !n.read)
    return l
  }, [notifs, tab])
  const todo = notifs.filter((n) => n.level === 'strong' && !n.handled).length

  return (
    <div className="view page-view inbox-view">
      <div className="topbar drag">
        <h2 className="task-h">站内信</h2>
        <div className="top-right">
          <button className="btn sm" onClick={() => void api.notify.readAll()}><CheckCheck size={14} /> 全部已读</button>
          <button className="btn sm ghost" data-tip="清除普通和已处理通知，保留待处理事项" onClick={() => void api.notify.clear()}><Trash2 size={14} /> 清空</button>
        </div>
      </div>
      <div className="page-body">
        <div className="page-col">
          <div className="page-intro">任务流转到你手上时（需要确认、需要回答、完成或出错）、服务启动或异常退出时，会在这里留下提醒，并同步弹出系统通知。</div>
          <Segmented
            value={tab}
            onChange={setTab}
            options={[
              { value: 'all', label: '全部' },
              { value: 'todo', label: `待处理${todo ? ` (${todo})` : ''}` },
              { value: 'unread', label: '未读' }
            ]}
          />
          <div className="notif-list" role="region" aria-label="站内信列表" tabIndex={-1}>
            {list.length === 0 && <div className="panel-empty">{tab === 'todo' ? '没有需要你处理的事项' : '暂无消息'}</div>}
            {list.map((n) => {
              const k = KIND[n.kind]
              const t = tasks.find((x) => x.id === n.taskId)
              const pending = n.level === 'strong' && !n.handled
              const svcId = n.ref?.startsWith('service:') ? n.ref.slice(8) : undefined
              const svc = svcId ? services.find((x) => x.id === svcId) : undefined
              const crashed = !!svc && n.title.startsWith('服务异常退出') && svc.run.status === 'crashed'
              return (
                <div key={n.id} className={cx('notif', n.kind, !n.read && 'unread', pending && 'todo')}>
                  <span className="notif-icon">{k.icon}</span>
                  <div className="notif-main">
                    <div className="notif-top">
                      <b>{n.title}</b>
                      {pending && <span className="tag hot">待处理</span>}
                      {!pending && n.level === 'strong' && <span className="tag" title={n.closed}>{n.closed ? '已取消' : '已处理'}</span>}
                      <small>{ago(n.ts)} · {fmtTime(n.ts).slice(5, 16)}</small>
                    </div>
                    <div className="notif-body">{n.body}</div>
                    {n.closed && <div className="notif-why">{n.closed}</div>}
                    <RemoveNotification notification={n} />
                  </div>
                  <div className="notif-act">
                    {crashed && t && (
                      <button
                        className="btn sm ai"
                        data-tip="将服务最近的输出发到对应任务，让 Claude 排查异常"
                        onClick={() => {
                          void markRead(n.id)
                          void askClaude(svc.id, { taskId: t.id })
                        }}
                      >
                        <Sparkles size={13} /> 让 Claude 看看
                      </button>
                    )}
                    {svc && (
                      <button
                        className={cx('btn sm', pending && !crashed && 'primary')}
                        onClick={() => {
                          void markRead(n.id)
                          void (t ? openTask(t.id) : Promise.resolve()).then(() => useStore.getState().openServices(svc.id))
                        }}
                      >
                        查看服务
                      </button>
                    )}
                    {n.ref?.startsWith('update:') && (
                      <button
                        className={cx('btn sm', pending && 'primary')}
                        onClick={() => {
                          void markRead(n.id)
                          useStore.setState({ updateOpen: true })
                        }}
                      >
                        {pending ? '查看更新' : '查看'}
                      </button>
                    )}
                    {t && !svc && (
                      <button
                        className={cx('btn sm', pending && 'primary')}
                        onClick={() => {
                          void markRead(n.id)
                          void openTask(t.id)
                        }}
                      >
                        {pending ? '去处理' : '查看'}
                      </button>
                    )}
                    {!n.read && <button className="btn sm ghost" onClick={() => void markRead(n.id)}>标为已读</button>}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

export function OpLogView() {
  const tasks = useStore((s) => s.tasks)
  const toast = useStore((s) => s.toast)
  const [actor, setActor] = useState<'all' | 'user' | 'agent' | 'system'>('all')
  const [search, setSearch] = useState('')
  const [rows, setRows] = useState<OpLogEntry[]>([])
  const [loading, setLoading] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = () => {
    setLoading(true)
    void api.oplog.list({ actor: actor === 'all' ? undefined : actor, search: search.trim() || undefined, limit: 600 }).then((r) => {
      setRows(r)
      setLoading(false)
    })
  }
  useEffect(load, [actor, search])
  useEffect(() => {
    return api.on('oplog:new', () => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(load, 400)
    })
  }, [actor, search])

  const titleOf = (id?: string) => (id ? (tasks.find((t) => t.id === id)?.title ?? id.slice(0, 8)) : '')

  return (
    <div className="view page-view">
      <div className="topbar drag">
        <h2 className="task-h">操作记录</h2>
        <div className="top-right">
          <button className="btn sm" onClick={load}><RefreshCw size={14} className={cx(loading && 'spin')} /> 刷新</button>
          <button className="btn sm" data-tip="导出全部操作记录，不受当前筛选影响" onClick={() => void api.oplog.export().then((p) => p && toast(`已导出：${p}`))}><Download size={14} /> 导出 CSV</button>
        </div>
      </div>
      <div className="page-body">
        <div className="page-col wide">
          <div className="page-intro">你的每一次操作、Claude 调用的每个工具、系统事件都会被追加记录在本机，仅保存在你的电脑上，用于审计与回溯。</div>
          <div className="oplog-filter">
            <Segmented
              value={actor}
              onChange={setActor}
              options={[
                { value: 'all', label: '全部' },
                { value: 'user', label: '我的操作' },
                { value: 'agent', label: 'Claude' },
                { value: 'system', label: '系统' }
              ]}
            />
            <input className="input" aria-label="搜索操作记录的动作、内容或目录" placeholder="搜索动作 / 内容 / 目录" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className="oplog-table">
            <div className="oplog-row head">
              <span>时间</span>
              <span>来源</span>
              <span>动作</span>
              <span>任务</span>
              <span>详情</span>
            </div>
            {rows.map((e) => (
              <div className="oplog-row" key={e.id}>
                <span className="mono">{fmtTime(e.ts)}</span>
                <span><i className={cx('actor', e.actor)}>{e.actor === 'user' ? '我' : e.actor === 'agent' ? 'Claude' : '系统'}</i></span>
                <span>{actionLabel(e.action)}</span>
                <span className="clip" title={e.taskId}>{titleOf(e.taskId)}</span>
                <span className="clip detail" title={e.detail}>{e.detail}</span>
              </div>
            ))}
            {!rows.length && <div className="panel-empty">没有匹配的记录</div>}
          </div>
        </div>
      </div>
    </div>
  )
}
