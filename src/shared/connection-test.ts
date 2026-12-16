import type { TaskEffort } from './effort'

export interface ConnectionTestInput {
  cwd: string
  model: string
  effort?: TaskEffort
}
export interface ConnectionTestContext {
  contextId: string
  gateway: string
  model: string
  canTest: boolean
  detail: string
}
export interface ConnectionTestResult extends ConnectionTestContext {
  id: string
  status: 'success' | 'error' | 'blocked' | 'cancelled' | 'stale'
  checkedAt: number
  elapsedMs: number
}
