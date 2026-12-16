import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, CircleMinus, CircleX, Play, Square } from 'lucide-react'
import type { ConnectionTestContext, ConnectionTestInput, ConnectionTestResult } from '@shared/connection-test'
import { api } from '../api'
import { useStore } from '../store'
import { Spinner } from './ui'

type Prepared = { input: ConnectionTestInput; context: ConnectionTestContext }

/** 轮询仅读本地配置；只有点击按钮才向 Claude Code 提交 hi。 */
export function ConnectionTest() {
  const state = useStore()
  const task = state.view === 'task' ? state.tasks.find(t => t.id === state.activeId) : undefined
  const selection = JSON.stringify([task?.id, task?.cwd, task?.model, task?.effort, state.view, state.draft.cwd, state.draft.model, state.draft.effort])
  const connectionSettings = JSON.stringify([state.settings.connectionMode, state.settings.proxy, state.settings.apiBaseUrl, state.settings.apiKeyEnc, state.settings.apiKeyKind, state.settings.extraEnv, state.settings.claudePath])
  const [context, setContext] = useState<ConnectionTestContext | null>(null)
  const [result, setResult] = useState<ConnectionTestResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const generation = useRef(0)
  const active = useRef<string | null>(null)
  const contextId = useRef('')
  const refresh = useRef<(() => Promise<Prepared | null>) | null>(null)

  useEffect(() => {
    const epoch = ++generation.current
    const previous = active.current
    active.current = null
    if (previous) void api.env.testCancel(previous).catch(() => undefined)
    contextId.current = ''
    setContext(null); setResult(null); setBusy(false); setNotice('')
    let reading = false
    const read = async (): Promise<Prepared | null> => {
      if (reading) return null
      reading = true
      try {
        const s = useStore.getState()
        const t = s.view === 'task' ? s.tasks.find(t => t.id === s.activeId) : undefined
        const cwd = t ? await api.tasks.runDir(t.id) : s.draft.cwd
        if (!cwd) throw new Error('请先选择项目，或恢复当前任务的工作文件夹。')
        const input: ConnectionTestInput = { cwd, model: (t ? t.model : s.draft.model) || '', effort: t ? t.effort : s.draft.effort }
        const next = await api.env.testContext(input)
        if (generation.current !== epoch) return null
        if (contextId.current && contextId.current !== next.contextId) {
          setResult(null)
          setNotice('配置或模型已变化，旧测试结果已失效，请重新测试。')
          const pending = active.current
          active.current = null; setBusy(false)
          if (pending) void api.env.testCancel(pending).catch(() => undefined)
        }
        contextId.current = next.contextId
        setContext(next)
        return { input, context: next }
      } catch {
        if (generation.current === epoch) {
          setContext(null); setResult(null)
          setNotice('无法确认当前测试配置，请检查项目目录与连接设置。')
          const pending = active.current
          active.current = null; setBusy(false)
          if (pending) void api.env.testCancel(pending).catch(() => undefined)
        }
        return null
      } finally { reading = false }
    }
    refresh.current = read
    void read()
    const timer = window.setInterval(() => { if (!document.hidden) void read() }, 3000)
    const off = api.on('app:focus', () => { void api.env.refresh().then(read).catch(() => undefined) })
    return () => {
      ++generation.current
      refresh.current = null
      window.clearInterval(timer); off()
      const pending = active.current
      active.current = null
      if (pending) void api.env.testCancel(pending).catch(() => undefined)
    }
  }, [selection, connectionSettings])

  const test = async () => {
    if (active.current) return
    const epoch = generation.current
    const id = crypto.randomUUID()
    active.current = id; setBusy(true); setResult(null); setNotice('')
    try {
      const prepared = await refresh.current?.()
      if (generation.current !== epoch || active.current !== id) return
      if (!prepared || !prepared.context.canTest) { setNotice(prepared?.context.detail || '尚未确认配置，请稍后再试。'); return }
      const reply = await api.env.test({ ...prepared.input, id, contextId: prepared.context.contextId })
      if (generation.current !== epoch || active.current !== id) return
      const current = await refresh.current?.()
      if (generation.current !== epoch || active.current !== id) return
      if (!current || current.context.contextId !== reply.contextId) {
        setNotice('配置或模型已变化，旧测试结果已失效，请重新测试。')
        return
      }
      setResult(reply)
    } catch {
      if (generation.current === epoch && active.current === id) setNotice('测试未能完成，请检查本机 Claude Code 后重试。')
    } finally {
      if (generation.current === epoch && active.current === id) { active.current = null; setBusy(false) }
    }
  }
  const cancel = () => { const id = active.current; if (id) void api.env.testCancel(id).catch(() => undefined) }
  const status = busy ? 'checking' : result?.status || 'neutral'
  const title = busy ? '正在发送 hi…' : result?.status === 'success' ? '测试成功，已收到回复' : result?.status === 'cancelled' ? '测试已取消' : result?.status === 'stale' ? '测试结果已失效' : result ? '测试未通过' : '尚未测试连接'
  return (
    <section className="connection-test" aria-label="测试连接" data-state={status}>
      <div className="row gap">
        {busy ? <Spinner size={18} /> : result?.status === 'success' ? <CheckCircle2 size={18} className="ico ok" /> : result && result.status !== 'cancelled' && result.status !== 'stale' ? <CircleX size={18} className="ico bad" /> : <CircleMinus size={18} className="ico neutral" />}
        <strong className="grow">{title}</strong>
        {busy ? <button className="btn sm" onClick={cancel}><Square size={12} /> 取消测试</button> : <button className="btn sm" disabled={!context?.canTest} data-tip="发送一次真实 hi，可能消耗少量额度；不自动重复发起，不影响当前聊天" onClick={() => void test()}><Play size={12} /> 测试连接</button>}
      </div>
      <div className="env-detail">网关：{context?.gateway || '尚未确认'} · 模型：{context?.model || '跟随本机配置'}</div>
      <p className="env-detail">仅点击后，使用当前任务的连接、模型与推理强度发送 hi。可能消耗少量额度；独立测试，不加入聊天记录，不启用工具、用户钩子或 MCP。</p>
      {(notice || result?.detail || context?.detail) && <div className="connection-test-detail" role="status">{notice || result?.detail || context?.detail}</div>}
      {result && <div className="env-detail">测试时间：{new Date(result.checkedAt).toLocaleTimeString()} · 耗时：{(result.elapsedMs / 1000).toFixed(1)} 秒；结果仅代表本次请求。</div>}
    </section>
  )
}
