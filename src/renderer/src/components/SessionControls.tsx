import { useState } from 'react'
import { AlertTriangle, ChevronDown, Copy, GitFork, History, MoreHorizontal, Plus, SquareTerminal } from 'lucide-react'
import type { TItem } from '@shared/timeline'
import { taskOperationBlock, useStore } from '../store'
import { cx, resumeCommand } from '../utils'
import { api } from '../api'
import { ContextMenu, Modal, Spinner, type CtxItem } from './ui'

export function sessionMenuItems(taskId: string): CtxItem[] {
  const s = useStore.getState()
  const reason = taskOperationBlock(taskId)
  return [
    { value: 'fork-session', label: '复制会话继续…', hint: reason || '复制当前会话历史，在同一工作目录继续', icon: <GitFork size={14} />, disabled: !!reason, onClick: () => s.requestRecovery(taskId, 'fork') },
    { value: 'fresh-session', label: '全新会话…', hint: reason || '不携带对话历史，保留记忆与权限', icon: <Plus size={14} />, disabled: !!reason, onClick: () => s.requestRecovery(taskId, 'fresh') },
    { value: 'session-history', label: '查看历史会话', hint: '合并显示历史，定位到会话分隔线', icon: <History size={14} />, disabled: !!s.taskOperation[taskId], onClick: () => void s.showSessions(taskId) }
  ]
}

export function SessionMenu({ taskId }: { taskId: string }) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const operation = useStore((s) => s.taskOperation[taskId])
  return <>
    <button className="icon-btn task-session-menu" aria-label="当前会话管理" aria-haspopup="menu" aria-expanded={!!menu} data-tip="会话管理：复制继续、全新会话、历史会话" disabled={!!operation} onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.right - 250, y: r.bottom + 5 }) }}><MoreHorizontal size={16} /></button>
    {menu && <ContextMenu {...menu} items={sessionMenuItems(taskId)} onClose={() => setMenu(null)} />}
  </>
}

export function RecoveryDialog() {
  const prompt = useStore((s) => s.recoverPrompt)
  const task = useStore((s) => s.tasks.find((t) => t.id === s.recoverPrompt?.taskId))
  const operation = useStore((s) => prompt ? s.taskOperation[prompt.taskId] : undefined)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  if (!prompt) return null
  const busy = working || !!operation
  const fork = prompt.kind === 'fork'
  const close = () => { if (!busy) { useStore.setState({ recoverPrompt: null }); setError('') } }
  const confirm = async () => {
    if (busy) return
    setWorking(true)
    setError('')
    try {
      if (await useStore.getState().recoverTask(prompt.taskId, prompt.kind, prompt.sessionId)) close()
      else setError('此次操作未完成。请查看提示中的实际错误；当前窗口不会把失败当作成功。')
    } finally { setWorking(false) }
  }
  return <Modal title={fork ? '确认复制当前会话继续？' : '确认切换到全新会话？'} width={460} className="session-modal" closable={!busy} onClose={close} footer={<><button className="btn" disabled={busy} onClick={close}>取消</button><button className="btn primary solid" disabled={busy || !task} onClick={() => void confirm()}>{busy ? <Spinner size={13} /> : fork ? <GitFork size={13} /> : <Plus size={13} />}{busy ? '正在切换并刷新…' : fork ? '确认复制继续' : '确认全新会话'}</button></>}>
    <div className="session-confirm-lead">{fork ? '复制已写入的当前会话历史，在新的会话中继续。' : '新的会话不携带当前对话内容，历史仍在这个任务中合并显示。'}</div>
    <div className="session-confirm-facts"><div><span>工作目录</span><b title={task?.cwd}>{task?.cwd || '任务已不存在'}</b></div><div><span>记忆与权限</span><b>保留当前任务设置</b></div><div><span>消息发送</span><b>不自动重发，不代你发送</b></div><div><span>当前会话</span><code>{prompt.sessionId}</code></div></div>
    <p className="context-note">切换后请自行决定是否继续输入。不同会话的草稿分开保存。运行中、有待审批事项或新会话尚未写入历史时不能切换；若供应商限制仍存在，新会话也可能被拒绝。</p>
    {task?.sessionPending && <div className="context-error">当前新会话尚未写入历史，不能继续恢复或复制。</div>}
    {error && <div className="context-error" role="alert">{error}</div>}
  </Modal>
}

export function RiskCard({ it, taskId }: { it: Extract<TItem, { kind: 'risk' }>; taskId?: string }) {
  const [open, setOpen] = useState(false)
  const [copying, setCopying] = useState(false)
  const [copied, setCopied] = useState(false)
  // 订阅实时状态，防止错误卡片在审批/压缩过程中仍允许会话操作。
  const task = useStore((s) => s.tasks.find((t) => t.id === taskId))
  const operation = useStore((s) => taskId ? s.taskOperation[taskId] : undefined)
  const pending = useStore((s) => s.perms.some((p) => p.taskId === taskId))
  const compacting = useStore((s) => taskId ? s.timelines[taskId]?.some((x) => x.kind === 'compact' && x.phase === 'running') : false)
  const origin = it.sessionId || task?.sessions?.find((p) => p.kind === 'original')?.id || task?.id
  const historical = !!task && origin !== (task.activeSessionId || task.id)
  const blocked = historical || !task || !!operation || pending || compacting || task.state === 'running' || task.state === 'waiting' || !!task.pendingCount || task.sessionPending
  const copy = async () => {
    if (copying) return
    setCopying(true)
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(it.ids.join('\n'))
      setCopied(true)
      useStore.getState().toast('已复制请求编号')
    } catch { useStore.getState().toast('未能复制编号，请展开详情后手动复制') }
    finally { setCopying(false) }
  }
  return <div className="risk-card" data-tid={it.id} role="alert">
    <div className="risk-heading"><span className="risk-icon"><AlertTriangle size={16} /></span><b>供应商反滥用限制</b><span className="risk-code">403</span></div>
    <p>供应商拒绝了本次请求。这不是 DeskCode 的权限审批，也不表示内容已成功发送。请保留请求编号，必要时联系供应商核查。</p>
    <div className="risk-details-actions"><button className={cx('btn sm', open && 'on')} aria-expanded={open} onClick={() => setOpen(!open)}><ChevronDown size={13} className={cx(open && 'flipped')} />{open ? '收起详情' : '查看详情'}</button>{it.ids.length > 0 && <button className="btn sm" disabled={copying} onClick={() => void copy()}><Copy size={12} />{copied ? '编号已复制' : '复制请求编号'}</button>}</div>
    {open && <div className="risk-details">{it.ids.length > 0 && <div className="risk-ids">请求编号：{it.ids.join(' · ')}</div>}<pre>{it.text}</pre></div>}
    {taskId && <div className="risk-recovery"><span>{historical ? '历史会话错误 · 仅供查看' : '手动选择下一步'}</span><div><button className="btn sm" disabled={blocked} onClick={() => useStore.getState().requestRecovery(taskId, 'fork')}><GitFork size={12} /> 复制会话继续…</button><button className="btn sm" disabled={blocked} onClick={() => useStore.getState().requestRecovery(taskId, 'fresh')}><Plus size={12} /> 全新会话…</button></div><small>{historical ? '这是历史会话的错误，不会用于切换当前新会话。' : task?.sessionPending ? '新会话尚未写入历史，不能再次复制或恢复。' : blocked ? '任务运行、待审批或会话处理中，暂不可切换。' : '将先明确确认；同目录，保留记忆与权限，不自动重发。'}</small></div>}
  </div>
}

export function ActiveSessionTerminal({ taskId }: { taskId: string }) {
  const task = useStore((s) => s.tasks.find((t) => t.id === taskId))
  const platform = useStore((s) => s.app.platform)
  const operation = useStore((s) => s.taskOperation[taskId])
  const pending = !!task?.sessionPending
  return <button className="icon-btn task-terminal" data-tip={pending ? '新会话尚未写入历史，暂不能在终端恢复' : '在终端中继续当前会话'} aria-label="在终端中继续当前会话" disabled={pending || !!operation || !task} onClick={() => { if (task && !task.sessionPending) void api.env.openTerminal(resumeCommand(platform, task.cwd, task.activeSessionId || task.id)) }}><SquareTerminal size={16} /></button>
}
