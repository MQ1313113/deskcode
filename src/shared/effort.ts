import type { ModelEntry } from './types'

/** 仅包含锁定 SDK Options.effort 与 CLI 明确支持的值；不是 thinking 开关。 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type EffortLevel = (typeof EFFORT_LEVELS)[number]
/** 空字符串表示完全继承 Claude Code 的设置与环境，不等同于 high。 */
export type TaskEffort = '' | EffortLevel
export interface SetEffortResult {
  ok: boolean
  effort?: TaskEffort
  error?: string
}
export const EFFORT_OPTIONS: { value: TaskEffort; label: string }[] = [
  { value: '', label: '默认（跟随 Claude Code）' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'xhigh', label: '超高' },
  { value: 'max', label: '最高' }
]
export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value)
}
export function isTaskEffort(value: unknown): value is TaskEffort {
  return value === '' || isEffortLevel(value)
}
/** 缺失和 false 不同；只在 CLI 同时明确报告支持与档位时开放非默认值。 */
export function effortLevelsFor(model: Pick<ModelEntry, 'supportsEffort' | 'supportedEffortLevels'> | undefined): EffortLevel[] {
  if (model?.supportsEffort !== true || !Array.isArray(model.supportedEffortLevels)) return []
  return EFFORT_LEVELS.filter((level) => model.supportedEffortLevels!.includes(level))
}
/** 允许实报别名和 canonical id；不按供应商、网关或模型名称猜能力。 */
export function effortModelFor(value: string, models: ModelEntry[]): ModelEntry | undefined {
  return models.find((model) => model.value === value) ?? models.find((model) => model.resolved === value)
}
export function effortError(value: TaskEffort, model: ModelEntry | undefined): string | undefined {
  if (!value) return undefined
  if (model?.supportsEffort === false) return '当前模型明确不支持推理强度，请选择默认。'
  if (!effortLevelsFor(model).includes(value)) return model?.supportsEffort === true && model.supportedEffortLevels?.length
    ? '当前模型未报告支持该推理强度，请重新选择或恢复默认。'
    : '当前环境未报告该模型的推理强度能力，请刷新模型列表或选择默认。'
  return undefined
}
