import type { TaskState } from './types'

/** pendingCount 只计审批；queuedCount 只计待执行输入，不能拿它当剩余 result 数。 */
export interface TaskStateSnapshot {
  state: TaskState
  pendingCount: number
  queuedCount: number
  turnActive: boolean
}

export interface TaskStateEvent extends TaskStateSnapshot {
  taskId: string
}

export function deriveTaskState(pendingCount: number, turnActive: boolean, queuedCount: number): TaskState {
  if (pendingCount > 0) return 'waiting'
  return turnActive || queuedCount > 0 ? 'running' : 'idle'
}
