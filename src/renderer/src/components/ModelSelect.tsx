import { useState } from 'react'
import { PenLine, RefreshCw } from 'lucide-react'
import { entryFor } from '@shared/models'
import type { ModelEntry } from '@shared/types'
import { selectModelsFor, useStore } from '../store'
import { ago } from '../utils'
import { Modal, Select, type MenuItem } from './ui'

const CUSTOM = '__custom'
const REFRESH = '__refresh'

function Label({ m }: { m: ModelEntry }) {
  return (
    <span className="model-label">
      {m.label}
      {m.custom && <span className="model-tag">自定义</span>}
    </span>
  )
}

/** 模型下拉框：列表来自 Claude Code（与终端里 /model 一致），换 Key / 环境变量后自动更新 */
export function ModelSelect({ value, onChange, cwd, up, width = 330, align, className, disabled }: { value: string; onChange: (v: string) => void; cwd?: string; up?: boolean; width?: number; align?: 'left' | 'right'; className?: string; disabled?: boolean }) {
  const models = useStore((s) => cwd === undefined ? s.models : selectModelsFor(s, cwd))
  const loading = useStore((s) => s.modelsLoading)
  const load = useStore((s) => s.loadModels)
  const toast = useStore((s) => s.toast)
  const [ask, setAsk] = useState(false)
  const [draft, setDraft] = useState('')

  const list = models.models
  const items: MenuItem[] = list.map((m) => ({ value: m.value, label: <Label m={m} />, hint: m.hint || undefined }))
  if (value && !list.some((m) => m.value === value)) {
    const e = entryFor(value, list)
    items.push({ value, label: <Label m={e} />, hint: '手动指定的模型' })
  }
  const status = models.source === 'cli' ? `来自 Claude Code · ${models.updatedAt ? ago(models.updatedAt) + '更新' : ''}` : `暂未从 Claude Code 读到列表${models.error ? `（${models.error}）` : ''}，显示的是内置列表`
  items.push(
    { value: '__div', label: '', divider: true },
    { value: CUSTOM, label: '其他模型…', hint: '手动填写模型 ID（第三方网关的模型名也可以）', icon: <PenLine size={14} /> },
    { value: REFRESH, label: loading ? '正在读取模型列表…' : '刷新模型列表', hint: status, icon: <RefreshCw size={14} className={loading ? 'spin' : undefined} /> }
  )
  const cur = entryFor(value, list)

  const pick = (v: string) => {
    if (v === CUSTOM) {
      setDraft(value && !list.some((m) => m.value === value) ? value : '')
      setAsk(true)
    } else if (v === REFRESH) {
      void load(cwd, true).then(() => {
        const state = useStore.getState()
        const m = cwd === undefined ? state.models : selectModelsFor(state, cwd)
        toast(m.source === 'cli' ? `已刷新：${m.models.length} 个模型` : `读取失败${m.error ? `：${m.error}` : ''}`)
      })
    } else if (v !== '__div') onChange(v)
  }
  const ok = () => {
    const v = draft.trim()
    if (!v) return
    setAsk(false)
    onChange(v)
  }

  return (
    <>
      <Select
        up={up}
        align={align}
        className={className}
        disabled={disabled}
        value={value}
        tip={`切换 Claude 模型；当前 ${cur.label}${cur.hint ? `（${cur.hint}）` : ''}${loading ? '，正在读取模型列表' : ''}`}
        items={items}
        width={width}
        onChange={pick}
        render={() => (
          <span className="model-chip" aria-label={cur.label}>
            {cur.short}
          </span>
        )}
      />
      {ask && (
        <Modal
          title="使用其他模型"
          width={460}
          onClose={() => setAsk(false)}
          footer={
            <>
              <button className="btn" onClick={() => setAsk(false)}>
                取消
              </button>
              <button className="btn primary" disabled={!draft.trim()} onClick={ok}>
                使用
              </button>
            </>
          }
        >
          <p className="muted" style={{ marginTop: 0 }}>
            填写 Claude Code 能识别的模型 ID，效果等同于在终端里执行 <code>/model 模型ID</code>。例如 <code>claude-opus-4-1</code>、<code>opus[1m]</code>，或第三方网关提供的模型名。
          </p>
          <input className="input" autoFocus aria-label="自定义模型 ID" value={draft} placeholder="模型 ID" onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && ok()} />
        </Modal>
      )}
    </>
  )
}
