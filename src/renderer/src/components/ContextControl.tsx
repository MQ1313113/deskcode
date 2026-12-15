import { useState } from 'react'
import { CircleHelp, Minimize2, RefreshCw } from 'lucide-react'
import type { ContextInfo } from '@shared/context'
import { taskOperationBlock, useStore } from '../store'
import { cx, fmtTime } from '../utils'
import { Modal, Spinner } from './ui'

export const tokensLabel = (n: number | undefined) => n == null || !Number.isFinite(n) ? '暂无数据' : n.toLocaleString('zh-CN')
const percentLabel = (info: ContextInfo | null | undefined) => info && Number.isFinite(info.percent) ? `${Math.round(info.percent * 10) / 10}%` : '—'
const thresholdLabel = (info: ContextInfo) => info.threshold == null ? '未提供' : `${Math.round(info.threshold * 10) / 10}%`

export function ContextControl({ taskId }: { taskId: string }) {
  const summary = useStore((s) => s.context[taskId])
  const full = useStore((s) => s.contextFull[taskId])
  const busy = useStore((s) => !!s.contextBusy[taskId])
  const error = useStore((s) => s.contextError[taskId])
  const operation = useStore((s) => s.taskOperation[taskId])
  const task = useStore((s) => s.tasks.find((t) => t.id === taskId))
  const pending = useStore((s) => s.perms.filter((p) => p.taskId === taskId).length)
  const compacting = useStore((s) => s.timelines[taskId]?.some((x) => x.kind === 'compact' && x.phase === 'running'))
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState<'now' | 'custom' | null>(null)
  const [focus, setFocus] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [localError, setLocalError] = useState('')
  const info = full ?? summary
  const known = !!summary && Number.isFinite(summary.percent)
  const percent = known ? Math.max(0, Math.min(100, summary.percent)) : 0
  const near = known && summary.threshold != null && summary.percent >= summary.threshold
  const blocked = task?.state === 'running' || task?.state === 'waiting' || !!task?.pendingCount || pending > 0 || task?.sessionPending || !!operation || compacting
  const tooltip = summary ? `当前模型：${summary.model || '未提供'}\n上下文：${tokensLabel(summary.used)} / ${tokensLabel(summary.max)} tokens（${percentLabel(summary)}${summary.estimated ? '，估算' : ''}）\n自动压缩：${summary.auto ? '已开启' : '已关闭'} · 阈值 ${thresholdLabel(summary)}\n已压缩 ${summary.count} 次\n点击查看详情或手动压缩` : '上下文用量暂无数据；不会推测模型上限或百分比。点击查看详情'
  const requestCompact = (kind: 'now' | 'custom') => {
    const reason = taskOperationBlock(taskId)
    if (reason) return useStore.getState().toast(reason)
    setLocalError('')
    setConfirm(kind)
  }
  const compact = async () => {
    if (submitting) return
    setSubmitting(true)
    setLocalError('')
    try {
      if (await useStore.getState().compactTask(taskId, confirm === 'custom' ? focus : '')) {
        setConfirm(null)
        setOpen(false)
      } else setLocalError('压缩未完成。请查看任务中的原生压缩状态或错误；不会显示虚假的成功结果。')
    } finally { setSubmitting(false) }
  }
  return <>
    <button type="button" className={cx('context-chip', near && 'near', compacting && 'compacting')} data-tip={open ? undefined : tooltip} aria-label={`上下文用量 ${percentLabel(summary)}，查看上下文详情`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      {compacting ? <Spinner size={17} /> : <svg className="context-ring" data-level={!known ? 'unknown' : percent >= 90 ? 'critical' : percent >= 80 ? 'high' : percent >= 60 ? 'medium' : 'normal'} viewBox="0 0 24 24" aria-hidden="true"><circle className="track" cx="12" cy="12" r="9" /><circle className="value" cx="12" cy="12" r="9" pathLength="100" strokeDasharray={`${percent} 100`} /></svg>}
      <span>{percentLabel(summary)}</span>
    </button>
    {open && !confirm && <Modal title="当前模型 · 上下文" width={440} className="context-modal" onClose={() => setOpen(false)} footer={<><button className="btn" disabled={blocked} data-tip={blocked ? '运行中、审批中或未写入的新会话不能压缩' : '使用 Claude Code 原生压缩，可能耗用模型额度'} onClick={() => requestCompact('custom')}>自定义压缩…</button><button className="btn primary solid" disabled={blocked} onClick={() => requestCompact('now')}><Minimize2 size={13} /> 立即压缩…</button></>}>
      {info ? <>
        <div className="context-model"><span>{info.model || '模型名称未提供'}</span><small>{info.estimated ? '估算用量' : '已报告用量'}</small></div>
        <div className="context-usage"><strong>{percentLabel(info)}</strong><span>{tokensLabel(info.used)} <small>/ {tokensLabel(info.max)} tokens</small></span></div>
        <div className="context-meter"><i style={{ width: `${Math.max(0, Math.min(100, Number.isFinite(info.percent) ? info.percent : 0))}%` }} /></div>
        <div className="context-facts"><div><span>自动压缩</span><span className="context-auto"><span className={cx('toggle', info.auto && 'on')} role="switch" aria-label="原生自动压缩开关（只读）" aria-checked={info.auto} aria-readonly="true" data-tip="这是 Claude Code 原生配置的实际状态；当前接口不支持在此修改"><span /></span>{info.auto ? '已开启' : '已关闭'}</span></div><div><span>触发阈值</span><b>{thresholdLabel(info)}</b></div><div><span>压缩次数</span><b>{Number.isFinite(info.count) ? info.count : '暂无数据'}</b></div></div>
        <div className="context-section"><b>用量分类</b><button className="btn sm" disabled={busy || !!operation || compacting} data-tip="主动查询原生完整上下文分类，可能联网并耗用额度" onClick={() => void useStore.getState().loadContext(taskId, true)}>{busy ? <Spinner size={12} /> : <RefreshCw size={12} />}{full ? '重新查询详情' : '查询完整详情'}</button></div>
        {info.categories.length ? <div className="context-categories">{info.categories.map((c, i) => <div key={`${c.name}:${i}`}><span>{c.name}</span><b>{tokensLabel(c.tokens)} <small>tokens</small></b></div>)}</div> : <div className="context-empty">{busy ? '正在查询原生用量分类…' : full ? '原生接口未提供分类数据' : '尚无分类数据。仅主动查询完整详情时可能联网。'}</div>}
        <div className="context-note">更新于 {fmtTime(info.at)} · 当前会话 {info.sessionId.slice(0, 8)}{info.estimated && <><br />估算仅供参考，不等同于账单或实际额度。</>}</div>
      </> : <><div className="context-empty roomy"><CircleHelp size={23} /><b>当前会话暂无上下文用量</b><span>不会推测模型上限、阈值或使用百分比。</span></div><button className="btn" disabled={busy || !!operation || compacting} onClick={() => void useStore.getState().loadContext(taskId, true)}>{busy ? <Spinner size={13} /> : <RefreshCw size={13} />} 主动查询完整详情</button><p className="context-note">完整查询可能联网并耗用额度；普通打开面板不会触发联网查询。</p></>}
      {error && <div className="context-error" role="alert">{error}</div>}
      {full === null && !busy && <div className="context-note">当前未获取到原生完整详情。未运行或已关闭的会话仅显示最近用量快照，不会为查询自动发送消息。</div>}
      {blocked && <div className="context-note">{task?.sessionPending ? '当前新会话尚未写入历史，请先在此会话发送消息。' : '运行中、待审批或正在处理会话时，手动压缩不可用。'}</div>}
    </Modal>}
    {confirm && <Modal title={confirm === 'custom' ? '自定义原生压缩' : '立即压缩上下文？'} width={440} closable={!submitting} onClose={() => setConfirm(null)} footer={<><button className="btn" disabled={submitting} onClick={() => setConfirm(null)}>取消</button><button className="btn primary solid" disabled={submitting || (confirm === 'custom' && !focus.trim())} onClick={() => void compact()}>{submitting ? <Spinner size={13} /> : <Minimize2 size={13} />}{submitting ? '正在原生压缩…' : '确认压缩'}</button></>}>
      <p className="context-note">使用 Claude Code 原生压缩，保留摘要后继续当前会话，不创建新会话，也不会自动重发消息。压缩可能调用模型并耗用供应商额度。</p>
      {confirm === 'custom' && <label className="compact-focus-label">希望保留的重点<textarea className="compact-focus" aria-label="自定义压缩保留重点" autoFocus maxLength={4000} value={focus} disabled={submitting} onChange={(e) => setFocus(e.target.value)} placeholder="例如：保留当前目标、关键决策、修改的文件和未完成事项" /></label>}
      {localError && <div className="context-error" role="alert">{localError}</div>}
    </Modal>}
  </>
}
