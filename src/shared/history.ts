// 历史分页 IPC 协议：messages 是 SDK 原始消息，不是 TItem 全量快照。
export interface HistoryRequest {
  /** 上一页返回的不透明游标；固定 revision，不能与 refresh/target 同用。 */
  before?: string
  /** 只返回目标所在的一页，不返回目标到最新的全部记录；未找到返回最新页。 */
  target?: { id?: string; kind?: string; q?: string }
  /** 强制重新完整恢复；旧游标在快照未被 LRU 淘汰时仍可读取。 */
  refresh?: boolean
}

/** 全历史导航摘要；永不包含图片 base64、附件正文或工具结果。 */
export interface HistoryUser {
  kind: 'user'
  id: string
  text: string
  images: number
  files?: number
  ts: number
  sessionId?: string
}

export interface HistoryPage {
  /** 仅当前完整用户轮次区间；开头必要时补入 desk_session 上下文。 */
  messages: any[]
  /** 更旧一页的游标；null 表示已经到头。 */
  before: string | null
  hasMore: boolean
  /** 同一 revision 的原始消息索引和游标永不随实时追加漂移。 */
  revision: string
  users: HistoryUser[]
  /** 页面独立警告；不得作为全量历史消息交给增量合并器。 */
  warnings: any[]
  targetFound?: boolean
  /** 原始消息范围 [start,end)，不计补入的 desk_session 与 warnings。 */
  start: number
  end: number
  total: number
}

/** 缓存游标过期须显式重开初页，不能悄悄拼接新 revision。 */
export const HISTORY_CURSOR_EXPIRED = 'HISTORY_CURSOR_EXPIRED'

/** 最新页恢复/索引期间来源持续变化；拒绝将稍旧缓存标为最新，调用方可提示稍后重试。 */
export const HISTORY_SOURCE_CHANGED = 'HISTORY_SOURCE_CHANGED'
