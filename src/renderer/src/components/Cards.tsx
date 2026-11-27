import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, ClipboardList, MessageCircleQuestion, ShieldAlert } from 'lucide-react'
import type { PermissionRequestInfo } from '@shared/types'
import { DiffView, Markdown } from './Markdown'
import { targetOf } from './Timeline'
import { useStore } from '../store'
import { cx, shortPath } from '../utils'

const VERB: Record<string, string> = {
  Bash: '运行命令',
  PowerShell: '运行命令',
  Edit: '修改文件',
  MultiEdit: '修改文件',
  Write: '写入文件',
  NotebookEdit: '修改笔记本',
  Read: '读取文件',
  Glob: '查找文件',
  Grep: '搜索内容',
  WebFetch: '访问网页',
  WebSearch: '联网搜索',
  Task: '启动子任务',
  Agent: '启动子任务'
}

function Preview({ req, cwd }: { req: PermissionRequestInfo; cwd?: string }) {
  const i = req.input ?? {}
  switch (req.toolName) {
    case 'Bash':
    case 'PowerShell':
      return (
        <>
          {i.description && <div className="perm-desc">{i.description}</div>}
          <pre className="term">
            <span className="prompt">$ </span>
            {i.command}
          </pre>
        </>
      )
    case 'Edit':
      return (
        <>
          <div className="perm-path">{shortPath(i.file_path, cwd)}</div>
          <DiffView oldText={i.old_string ?? ''} newText={i.new_string ?? ''} limit={40} />
        </>
      )
    case 'MultiEdit':
      return (
        <>
          <div className="perm-path">{shortPath(i.file_path, cwd)}</div>
          {(i.edits ?? []).slice(0, 5).map((e: any, k: number) => (
            <DiffView key={k} oldText={e.old_string ?? ''} newText={e.new_string ?? ''} limit={20} />
          ))}
        </>
      )
    case 'Write':
      return (
        <>
          <div className="perm-path">{shortPath(i.file_path, cwd)}</div>
          <DiffView oldText="" newText={i.content ?? ''} limit={30} />
        </>
      )
    default: {
      const t = targetOf({ name: req.toolName, input: i }, cwd)
      const raw = JSON.stringify(i, null, 2)
      return (
        <>
          {t && <div className="perm-path">{t}</div>}
          {raw.length > 2 && <pre className="out">{raw.length > 1500 ? raw.slice(0, 1500) + '\n…' : raw}</pre>}
        </>
      )
    }
  }
}

/**
 * 卡片正文：内容再长也只在正文里滚动，标题和下面的“允许 / 拒绝”按钮始终固定在卡片上下沿，不会被挤出可视区域。
 * 内容没看完时，在底部给一个“还有内容，向下查看”的提示，避免没看完就点了允许。
 */
function AskBody({ className, children }: { className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState(false)
  const measure = useCallback(() => {
    const el = ref.current
    if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 6)
  }, [])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (inner.current) ro.observe(inner.current)
    return () => ro.disconnect()
  }, [measure])
  return (
    <div className="ask-body-wrap">
      <div ref={ref} className={cx('ask-body', className)} onScroll={measure}>
        <div ref={inner} className="ask-inner">
          {children}
        </div>
      </div>
      {more && (
        <button className="ask-more" onClick={() => ref.current?.scrollTo({ top: ref.current.scrollHeight, behavior: 'smooth' })}>
          <ChevronDown size={13} /> 还有内容，向下查看
        </button>
      )}
    </div>
  )
}

export function PermissionCard({ req, cwd }: { req: PermissionRequestInfo; cwd?: string }) {
  const respond = useStore((s) => s.respondPerm)
  const [denying, setDenying] = useState(false)
  const [reason, setReason] = useState('')
  const verb = VERB[req.toolName] ?? `使用工具 ${req.toolName}`
  return (
    <div className="ask-card perm">
      <div className="ask-head">
        <ShieldAlert size={16} />
        <b>Claude 想要{verb}</b>
        <span className="ask-tag">需要你确认</span>
      </div>
      <AskBody>
        <Preview req={req} cwd={cwd} />
        {req.blockedPath && <div className="perm-note">涉及目录：{req.blockedPath}</div>}
        {req.decisionReason && <div className="perm-note">{req.decisionReason}</div>}
      </AskBody>
      {denying ? (
        <div className="ask-foot col">
          <input
            autoFocus
            className="input"
            placeholder="告诉 Claude 为什么拒绝，或让它换个做法（可留空）"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void respond(req.requestId, { behavior: 'deny', message: reason.trim() || undefined })
            }}
          />
          <div className="row">
            <button className="btn danger" onClick={() => void respond(req.requestId, { behavior: 'deny', message: reason.trim() || undefined })}>
              确认拒绝
            </button>
            <button className="btn ghost" onClick={() => setDenying(false)}>
              返回
            </button>
          </div>
        </div>
      ) : (
        <div className="ask-foot">
          <button className="btn primary" onClick={() => void respond(req.requestId, { behavior: 'allow' })}>
            <Check size={14} /> 允许一次
          </button>
          {req.canAlwaysAllow && (
            <button className="btn" onClick={() => void respond(req.requestId, { behavior: 'allow', always: true })}>
              本会话内始终允许
            </button>
          )}
          <button className="btn ghost" onClick={() => setDenying(true)}>
            拒绝
          </button>
        </div>
      )}
    </div>
  )
}

interface Q {
  question: string
  header?: string
  multiSelect?: boolean
  options: { label: string; description?: string }[]
}

export function QuestionCard({ req }: { req: PermissionRequestInfo }) {
  const respond = useStore((s) => s.respondPerm)
  const questions: Q[] = req.input?.questions ?? []
  const [picked, setPicked] = useState<Record<number, string[]>>({})
  const [other, setOther] = useState<Record<number, string>>({})
  const [useOther, setUseOther] = useState<Record<number, boolean>>({})

  const answerOf = (i: number): string => {
    const base = (picked[i] ?? []).join(', ')
    if (useOther[i] && other[i]?.trim()) return questions[i].multiSelect && base ? `${base}, ${other[i].trim()}` : other[i].trim()
    return base
  }
  const complete = questions.length > 0 && questions.every((_, i) => !!answerOf(i))
  const toggle = (qi: number, label: string, multi?: boolean) => {
    setUseOther((u) => (multi ? u : { ...u, [qi]: false }))
    setPicked((p) => {
      const cur = p[qi] ?? []
      if (multi) return { ...p, [qi]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] }
      return { ...p, [qi]: [label] }
    })
  }
  const submit = () => {
    const answers: Record<string, string> = {}
    questions.forEach((q, i) => (answers[q.question] = answerOf(i)))
    void respond(req.requestId, { behavior: 'allow', updatedInput: { ...req.input, questions, answers } })
  }
  return (
    <div className="ask-card question">
      <div className="ask-head">
        <MessageCircleQuestion size={16} />
        <b>Claude 想先问你几个问题</b>
        <span className="ask-tag">等你回答</span>
      </div>
      <AskBody>
        {questions.map((q, qi) => (
          <div className="q-block" key={qi}>
            <div className="q-title">
              {q.header && <span className="q-chip">{q.header}</span>}
              {q.question}
              {q.multiSelect && <span className="q-multi">可多选</span>}
            </div>
            <div className="q-opts">
              {q.options.map((o) => {
                const on = (picked[qi] ?? []).includes(o.label) && !(useOther[qi] && !q.multiSelect)
                return (
                  <button key={o.label} className={cx('q-opt', on && 'on')} onClick={() => toggle(qi, o.label, q.multiSelect)}>
                    <span className={cx('q-mark', q.multiSelect && 'sq')}>{on && <Check size={11} />}</span>
                    <span className="q-text">
                      <b>{o.label}</b>
                      {o.description && <small>{o.description}</small>}
                    </span>
                  </button>
                )
              })}
              <div className={cx('q-opt other', useOther[qi] && 'on')}>
                <span
                  className={cx('q-mark', q.multiSelect && 'sq')}
                  onClick={() => {
                    setUseOther((u) => ({ ...u, [qi]: !u[qi] }))
                    if (!q.multiSelect) setPicked((p) => ({ ...p, [qi]: [] }))
                  }}
                >
                  {useOther[qi] && <Check size={11} />}
                </span>
                <input
                  className="q-input"
                  placeholder="其他（自己填写）"
                  value={other[qi] ?? ''}
                  onFocus={() => {
                    setUseOther((u) => ({ ...u, [qi]: true }))
                    if (!q.multiSelect) setPicked((p) => ({ ...p, [qi]: [] }))
                  }}
                  onChange={(e) => setOther((o) => ({ ...o, [qi]: e.target.value }))}
                />
              </div>
            </div>
          </div>
        ))}
      </AskBody>
      <div className="ask-foot">
        <button className="btn primary" disabled={!complete} onClick={submit}>
          提交回答
        </button>
        <button className="btn ghost" onClick={() => void respond(req.requestId, { behavior: 'deny', message: '用户跳过了这些问题，请按你的最佳判断继续，或稍后再问。' })}>
          跳过
        </button>
      </div>
    </div>
  )
}

export function PlanCard({ req }: { req: PermissionRequestInfo }) {
  const respond = useStore((s) => s.respondPerm)
  const [revising, setRevising] = useState(false)
  const [fb, setFb] = useState('')
  const fromTimeline = useStore((s) => {
    const items = s.timelines[req.taskId] ?? []
    const it = items.find((i) => i.kind === 'tool' && i.id === req.toolUseId) as any
    return it?.input?.plan as string | undefined
  })
  const planText = [req.input?.plan, req.planText, fromTimeline].find((x) => typeof x === 'string' && x.trim()) as string | undefined
  return (
    <div className="ask-card plan">
      <div className="ask-head">
        <ClipboardList size={16} />
        <b>Claude 给出了执行计划</b>
        <span className="ask-tag">等你确认</span>
      </div>
      <AskBody className="plan-body">
        <Markdown text={planText ?? '（计划内容未能读取，请查看上方对话中的计划）'} />
      </AskBody>
      {revising ? (
        <div className="ask-foot col">
          <input
            autoFocus
            className="input"
            placeholder="说说想怎么调整这份计划"
            value={fb}
            onChange={(e) => setFb(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && fb.trim()) void respond(req.requestId, { behavior: 'deny', message: `请修改计划：${fb.trim()}` })
            }}
          />
          <div className="row">
            <button className="btn primary" disabled={!fb.trim()} onClick={() => void respond(req.requestId, { behavior: 'deny', message: `请修改计划：${fb.trim()}` })}>
              发送修改意见
            </button>
            <button className="btn ghost" onClick={() => setRevising(false)}>
              返回
            </button>
          </div>
        </div>
      ) : (
        <div className="ask-foot">
          <button className="btn primary" onClick={() => void respond(req.requestId, { behavior: 'allow', switchMode: 'acceptEdits' })}>
            批准并开始（自动接受编辑）
          </button>
          <button className="btn" onClick={() => void respond(req.requestId, { behavior: 'allow', switchMode: 'default' })}>
            批准（逐项确认）
          </button>
          <button className="btn ghost" onClick={() => setRevising(true)}>
            继续修改
          </button>
        </div>
      )}
    </div>
  )
}

const isEditable = (t: EventTarget | null) => {
  const e = t as HTMLElement | null
  return !!e && !!e.tagName && (e.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.tagName))
}

const labelOf = (p: PermissionRequestInfo) => (p.toolName === 'AskUserQuestion' ? 'Claude 的提问' : p.toolName === 'ExitPlanMode' ? '执行计划' : (VERB[p.toolName] ?? p.toolName))

/**
 * 多个待确认事项：叠成一摞，一次只处理一张，可以左右切换。
 * - 没显示的卡片依旧挂载（只是隐藏），所以在“提问”卡里填了一半的答案，切走再切回来不会丢。
 * - 当前这张处理完后，自动落到下一张（已是最后一张则落到上一张）。
 * - 新来的卡片只会排到后面，不会把你正在看的这张顶掉。
 */
export function PendingCards({ taskId, cwd }: { taskId: string; cwd?: string }) {
  const allPerms = useStore((s) => s.perms)
  const respond = useStore((s) => s.respondPerm)
  const perms = allPerms.filter((p) => p.taskId === taskId)
  const n = perms.length
  // 只有“命令 / 文件操作”这类审批可以批量处理；提问和计划必须逐个回答
  const batchable = perms.filter((p) => p.toolName !== 'AskUserQuestion' && p.toolName !== 'ExitPlanMode')
  const [armed, setArmed] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [dir, setDir] = useState<'l' | 'r'>('r')
  const lastIdx = useRef(0)

  let idx = perms.findIndex((p) => p.requestId === activeId)
  if (idx < 0) idx = Math.min(lastIdx.current, n - 1) // 当前这张被处理掉了：原位置上的下一张顶上来
  const curId = perms[idx]?.requestId ?? null
  useEffect(() => {
    lastIdx.current = Math.max(idx, 0)
    if (curId !== activeId) setActiveId(curId)
  }, [idx, curId, activeId])

  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(false), 4000)
    return () => clearTimeout(t)
  }, [armed])
  useEffect(() => {
    if (batchable.length < 2) setArmed(false)
  }, [batchable.length])

  const go = (to: number) => {
    if (n < 2) return
    setDir(to > idx ? 'r' : 'l')
    setActiveId(perms[((to % n) + n) % n].requestId) // 首尾相连
  }
  // ← / → 切换（正在输入文字或有弹窗时不响应）
  useEffect(() => {
    if (n < 2) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      if (isEditable(e.target) || document.querySelector('.modal-mask')) return
      e.preventDefault()
      go(idx + (e.key === 'ArrowRight' ? 1 : -1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (!n) return null
  const multi = n > 1
  const behind = Math.min(n - 1, 2)
  return (
    <div className={cx('pending', multi && 'multi')}>
      {multi && (
        <div className="pending-bar">
          <ShieldAlert size={15} />
          <b>
            第 {idx + 1} / {n} 项
          </b>
          <span className="pending-nav">
            <button className="icon-btn sm" aria-label="上一项" title="上一项（←）" onClick={() => go(idx - 1)}>
              <ChevronLeft size={16} />
            </button>
            {n <= 8 && (
              <span className="pending-dots">
                {perms.map((p, i) => (
                  <button key={p.requestId} aria-label={`第 ${i + 1} 项：${labelOf(p)}`} title={`第 ${i + 1} 项：${labelOf(p)}`} className={cx('pdot', i === idx && 'on')} onClick={() => go(i)} />
                ))}
              </span>
            )}
            <button className="icon-btn sm" aria-label="下一项" title="下一项（→）" onClick={() => go(idx + 1)}>
              <ChevronRight size={16} />
            </button>
          </span>
          <span className="pending-hint">{batchable.length > 1 ? '← → 切换，处理完自动看下一项' : '处理完自动看下一项'}</span>
          {batchable.length > 1 && (
            <span className="pending-actions">
              <button
                className={cx('btn sm', armed ? 'warn' : 'primary')}
                title="对所有命令 / 文件操作点“允许一次”，不会记住为“始终允许”"
                onClick={() => {
                  if (!armed) return setArmed(true)
                  setArmed(false)
                  batchable.forEach((p) => void respond(p.requestId, { behavior: 'allow' }))
                }}
              >
                {armed ? `再点一次，确认允许 ${batchable.length} 项` : `全部允许一次（${batchable.length}）`}
              </button>
              <button
                className="btn sm ghost"
                onClick={() => {
                  setArmed(false)
                  batchable.forEach((p) => void respond(p.requestId, { behavior: 'deny' }))
                }}
              >
                全部拒绝
              </button>
            </span>
          )}
        </div>
      )}
      <div className={cx('stack', `behind-${behind}`)} data-dir={dir}>
        {perms.map((p, i) => (
          <div key={p.requestId} className={cx('stack-card', i === idx && 'active')} hidden={i !== idx}>
            {p.toolName === 'AskUserQuestion' ? <QuestionCard req={p} /> : p.toolName === 'ExitPlanMode' ? <PlanCard req={p} /> : <PermissionCard req={p} cwd={cwd} />}
          </div>
        ))}
      </div>
    </div>
  )
}
