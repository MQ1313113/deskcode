// Claude Code 返回的模型信息（英文）→ 界面上显示的中文名称 / 说明 / 版本号
import type { ModelEntry } from './types'
import { EFFORT_LEVELS, isEffortLevel } from './effort'

export interface RawModel {
  value: string
  resolvedModel?: string
  displayName?: string
  description?: string
  supportsEffort?: boolean
  supportedEffortLevels?: string[]
}

const PHRASES: [RegExp, string][] = [
  [/^Best for everyday, complex tasks$/i, '适合日常和复杂任务'],
  [/^Most capable for your hardest and longest-running tasks$/i, '能力最强，适合最难、耗时最长的任务'],
  [/^Most capable for complex work$/i, '能力最强，适合复杂工作'],
  [/^Efficient for routine tasks$/i, '高效，适合常规任务'],
  [/^Best for everyday tasks$/i, '适合日常任务'],
  [/^Fastest for quick answers$/i, '速度最快，适合快速问答'],
  [/^Previous (\w+) version$/i, '上一代 $1'],
  [/^Legacy$/i, '旧版'],
  [/^Custom model$/i, '自定义模型'],
  [/^Custom (\w+) model$/i, '自定义 $1 模型'],
  [/^(.+?) for long sessions$/i, '$1，适合长会话'],
  [/^(.+?) with 1M context$/i, '$1（100 万上下文）'],
  [/^Use the default model \(currently (.+)\)$/i, '默认模型（当前为 $1）']
]

function price(seg: string): string | null {
  // $4/$20 per Mtok ($0.50/$2.50 for prompts over 100k)
  const m = /^\$([\d.]+)\/\$([\d.]+) per Mtok(?:\s*\(\$([\d.]+)\/\$([\d.]+) for prompts over (\d+)k\))?$/i.exec(seg.trim())
  if (!m) return null
  let s = `输入 $${m[1]} / 输出 $${m[2]} 每百万 token`
  if (m[3]) s += `（提示超过 ${Number(m[5]) / 10} 万 token 时 $${m[3]} / $${m[4]}）`
  return s
}

export function zhSegment(seg: string): string {
  const s = seg.trim()
  const p = price(s)
  if (p) return p
  for (const [re, to] of PHRASES) if (re.test(s)) return s.replace(re, to)
  return s
}

export function zhName(name: string): string {
  return name
    .replace(/^Default \(recommended\)$/i, '默认（推荐）')
    .replace(/\s*\(1M context\)$/i, '（100 万上下文）')
    .replace(/^Custom model$/i, '自定义模型')
}

/** claude-opus-5-5 → 5.5；claude-3-7-sonnet-20250219 → 3.7；glm-4.6 → 4.6 */
export function versionOf(id: string): string {
  const s = (id || '').replace(/\[[^\]]*\]$/, '')
  let m = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(s)
  if (m) return m[2] ? `${m[1]}.${m[2]}` : m[1]
  m = /^claude-(\d+)(?:-(\d{1,2}))?-[a-z]+/i.exec(s)
  if (m) return m[2] ? `${m[1]}.${m[2]}` : m[1]
  m = /(\d+(?:\.\d+)+)/.exec(s)
  return m ? m[1] : ''
}

const DEFAULT_RE = /^Use the default model \(currently (.+)\)$/i

export function toEntries(raw: RawModel[], opts: { settingsModel?: string } = {}): ModelEntry[] {
  const out: ModelEntry[] = []
  const seen = new Set<string>()
  for (const r of raw) {
    if (!r || typeof r.value !== 'string') continue
    const isDefault = r.value === 'default'
    const value = isDefault ? '' : r.value
    if (seen.has(value)) continue
    seen.add(value)
    const displayName = String(r.displayName || r.value)
    const description = String(r.description || '')
    const segs = description.split(' · ').map((x) => x.trim()).filter(Boolean)
    const resolved = r.resolvedModel ? String(r.resolvedModel) : undefined
    const custom = /^Custom\b/i.test(description) || /^Custom\b/i.test(segs[0] || '')
    let label = zhName(displayName)
    let short = label
    let rest = segs
    if (isDefault) {
      const cur = DEFAULT_RE.exec(segs[0] || '')?.[1] ?? ''
      label = cur ? `默认（${cur}）` : '默认模型'
      short = cur ? `默认 · ${cur}` : '默认模型'
      rest = segs.slice(cur ? 1 : 0)
      if (opts.settingsModel) {
        label = `默认（Claude Code 设置：${opts.settingsModel}）`
        short = `默认 · ${opts.settingsModel}`
      }
    } else if (segs[0] && segs[0].toLowerCase().startsWith(displayName.replace(/\s*\(.*\)$/, '').toLowerCase()) && /\d/.test(segs[0]) && !/ for | with /i.test(segs[0])) {
      // 第一段是 “Opus 5.5” 这样的名称 + 版本号
      label = segs[0] + (/\(1M context\)/i.test(displayName) ? '（100 万上下文）' : '')
      short = label
      rest = segs.slice(1)
    }
    const version = versionOf(resolved || value) || (/(\d+(?:\.\d+)*)\s*$/.exec(label.replace(/（.*）$/, ''))?.[1] ?? '')
    const hintParts = rest.map(zhSegment)
    if (resolved && resolved !== value && !label.includes(resolved)) hintParts.push(resolved)
    else if (!isDefault && value && value !== label && !hintParts.includes(value)) hintParts.push(value)
    const supportsEffort = typeof r.supportsEffort === 'boolean' ? r.supportsEffort : undefined
    const reportedLevels = Array.isArray(r.supportedEffortLevels) ? r.supportedEffortLevels.filter(isEffortLevel) : undefined
    const supportedEffortLevels = reportedLevels ? EFFORT_LEVELS.filter((level) => reportedLevels.includes(level)) : undefined
    out.push({ value, label, short, hint: hintParts.join(' · '), resolved, version: version || undefined, custom: custom || undefined, displayName, description, supportsEffort, supportedEffortLevels })
  }
  if (!seen.has('')) out.unshift({ value: '', label: '默认模型', short: '默认模型', hint: '使用 Claude Code 的默认模型', displayName: 'Default', description: '' })
  return out
}

/** 读取失败时的内置列表（与旧版本一致） */
export const FALLBACK_MODELS: ModelEntry[] = [
  { value: '', label: '默认模型', short: '默认模型', hint: '使用 Claude Code 的默认模型', displayName: 'Default', description: '' },
  { value: 'opus', label: 'Opus', short: 'Opus', hint: '能力强，适合复杂任务', displayName: 'Opus', description: '' },
  { value: 'sonnet', label: 'Sonnet', short: 'Sonnet', hint: '高效，适合常规任务', displayName: 'Sonnet', description: '' },
  { value: 'haiku', label: 'Haiku', short: 'Haiku', hint: '速度最快', displayName: 'Haiku', description: '' }
]

/** 不在列表里的模型（例如手动填写的模型 ID）显示成什么 */
export function entryFor(value: string, list: ModelEntry[]): ModelEntry {
  const exact = list.find((m) => m.value === value)
  if (exact) return exact
  const mapped = list.find((m) => m.resolved === value)
  if (mapped) return { ...mapped, value }
  return { value, label: value, short: value, hint: '手动指定的模型', custom: true, displayName: value, description: '', version: versionOf(value) || undefined }
}
