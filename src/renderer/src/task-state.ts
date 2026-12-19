import type { TaskListItem, TaskState } from '@shared/types'

interface SessionTicket {
  taskId: string
  sessionId: string
  sessionEpoch: number
}

interface SendTicket extends SessionTicket {
  stateRevision: number
}

interface ListTicket {
  request: number
  revision: number
  sessions: Map<string, string>
}

const sessionId = (task: TaskListItem) => task.activeSessionId || task.id

/**
 * IPC 回执只是接受请求，不是运行状态事件。用本地接收顺序保护权威状态，
 * 不依赖时钟、result 消息或额外后端字段；会话 epoch 同时防止 A → B → A 的旧回执。
 */
export class TaskStateOrder {
  private revision = 0
  private listRequest = 0
  private versions = new Map<string, number>()
  private authorities = new Map<string, number>()
  private sessions = new Map<string, string>()
  private sessionEpochs = new Map<string, number>()
  private events = new Map<string, { revision: number; state: TaskState; pendingCount: number }>()

  private touch(id: string): number {
    const revision = ++this.revision
    this.versions.set(id, revision)
    return revision
  }

  private authoritativeTouch(id: string): number {
    const revision = this.touch(id)
    this.authorities.set(id, revision)
    return revision
  }

  private observeSession(task: TaskListItem) {
    const previous = this.sessions.get(task.id)
    const next = sessionId(task)
    if (previous !== undefined && previous !== next) this.replaceSession(task.id)
    this.sessions.set(task.id, next)
  }

  receiveState(id: string, state: TaskState, pendingCount: number) {
    // 新建任务还没收到 create 回执时也必须记住事件。
    this.events.set(id, { revision: this.authoritativeTouch(id), state, pendingCount })
  }

  replaceSession(id: string) {
    this.sessionEpochs.set(id, (this.sessionEpochs.get(id) ?? 0) + 1)
    this.authoritativeTouch(id)
  }

  captureSession(task: TaskListItem): SessionTicket {
    this.observeSession(task)
    return { taskId: task.id, sessionId: sessionId(task), sessionEpoch: this.sessionEpochs.get(task.id) ?? 0 }
  }

  beginSend(task: TaskListItem): SendTicket {
    const session = this.captureSession(task)
    this.touch(task.id)
    return { ...session, stateRevision: this.authorities.get(task.id) ?? 0 }
  }

  sameSession(ticket: SessionTicket, task: TaskListItem): boolean {
    this.observeSession(task)
    return task.id === ticket.taskId && sessionId(task) === ticket.sessionId && (this.sessionEpochs.get(task.id) ?? 0) === ticket.sessionEpoch
  }

  acceptSend(ticket: SendTicket, task: TaskListItem): TaskListItem {
    const unchanged = (this.authorities.get(task.id) ?? 0) === ticket.stateRevision
    this.touch(task.id)
    return {
      ...task,
      // 尚有审批时，成功入队不表示已经开始执行。
      state: unchanged && task.state !== 'waiting' && task.pendingCount === 0 ? 'running' : task.state,
      updatedAt: Date.now(),
      unread: false
    }
  }

  beginCreate(id: string): number {
    return this.touch(id)
  }

  acceptCreate(revision: number, task: TaskListItem, current?: TaskListItem): TaskListItem {
    const version = this.versions.get(task.id) ?? 0
    let next = current && version > revision ? current : task
    const event = this.events.get(task.id)
    if (event && event.revision > revision && event.revision === version) {
      next = { ...next, state: event.state, pendingCount: event.pendingCount }
    }
    this.observeSession(next)
    this.authoritativeTouch(task.id)
    return next
  }

  beginList(current: TaskListItem[]): ListTicket {
    for (const task of current) this.observeSession(task)
    return { request: ++this.listRequest, revision: this.revision, sessions: new Map(current.map((task) => [task.id, sessionId(task)])) }
  }

  acceptList(ticket: ListTicket, incoming: TaskListItem[], current: TaskListItem[]): TaskListItem[] | null {
    // 以最新发起的请求为准，而非最新返回的请求（新请求失败也不倒退）。
    if (ticket.request !== this.listRequest) return null
    for (const task of current) this.observeSession(task)
    const existing = new Map(current.map((task) => [task.id, task]))
    const changed = (task: TaskListItem) => (this.versions.get(task.id) ?? 0) > ticket.revision || ticket.sessions.get(task.id) !== sessionId(task)
    const ids = new Set(incoming.map((task) => task.id))
    const next = incoming.map((task) => {
      const old = existing.get(task.id)
      // 保留整个更新后的任务，旧响应不能回滚会话、状态或发送后的已读信息。
      if (old && changed(old)) return old
      const event = this.events.get(task.id)
      const item = event && event.revision > ticket.revision ? { ...task, state: event.state, pendingCount: event.pendingCount } : task
      this.observeSession(item)
      this.authoritativeTouch(task.id)
      return item
    })
    for (const task of current) {
      if (ids.has(task.id)) continue
      // 列表发起后创建或更新的任务也不能被旧快照删掉。
      if (changed(task)) next.push(task)
      else this.authoritativeTouch(task.id)
    }
    return next
  }
}
