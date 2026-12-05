import { app, BrowserWindow, Notification } from 'electron'
import { randomUUID } from 'node:crypto'
import { addNotification, allNotifications, closeStaleApprovals, getSettings, resolveNotificationsByRef, resolveTaskNotifications } from './store'
import { oplog } from './oplog'
import type { AppNotification } from '@shared/types'

type Emit = (channel: string, payload: any) => void
let emit: Emit = () => undefined
let getWin: () => BrowserWindow | null = () => null
let activeTaskId: string | null = null

export function initNotify(winGetter: () => BrowserWindow | null, emitter: Emit) {
  getWin = winGetter
  emit = emitter
}

export function setActiveTask(id: string | null) {
  activeTaskId = id
}

export function refreshBadge() {
  const strong = allNotifications().filter((n) => n.level === 'strong' && !n.handled).length
  try {
    app.setBadgeCount(strong)
  } catch {
    /* ignore */
  }
}

/** 站内信 + 强提醒：任务流转到你（需要确认 / 回答问题 / 完成 / 出错）时触发 */
export function notify(p: { kind: AppNotification['kind']; level: AppNotification['level']; taskId?: string; title: string; body: string; ref?: string }): AppNotification {
  const n: AppNotification = { id: randomUUID(), ts: Date.now(), kind: p.kind, level: p.level, taskId: p.taskId, title: p.title, body: p.body, read: false, handled: false, ref: p.ref }
  const win = getWin()
  const focused = !!win && win.isVisible() && !win.isMinimized() && win.isFocused()
  const viewing = focused && !!p.taskId && p.taskId === activeTaskId
  // 正在看这个任务时，普通提醒直接视为已读
  if (viewing && p.level === 'normal') n.read = true

  addNotification(n)
  emit('notify:new', n)
  oplog('system', `notify.${p.kind}`, { taskId: p.taskId, detail: `${p.title} — ${p.body}` })

  const s = getSettings()
  if (s.notifyOS && !viewing && Notification.isSupported()) {
    try {
      const note = new Notification({ title: p.title, body: p.body, silent: !s.notifySound || p.level !== 'strong', urgency: p.level === 'strong' ? 'critical' : 'normal' })
      note.on('click', () => {
        // 系统通知可能比站内信活得久；已删除的提醒不再触发任何跳转。
        if (!allNotifications().some((x) => x.id === n.id)) return
        const w = getWin()
        if (w) {
          if (w.isMinimized()) w.restore()
          w.show()
          w.focus()
        }
        emit('notify:open', { taskId: p.taskId, id: n.id })
      })
      note.show()
    } catch (e) {
      console.warn('[notify] 系统通知失败', e)
    }
  }
  if (p.level === 'strong' && !focused) {
    try {
      if (process.platform === 'darwin') app.dock?.bounce('critical')
      else win?.flashFrame(true)
    } catch {
      /* ignore */
    }
  }
  refreshBadge()
  return n
}

export function resolveForTask(taskId: string, kinds: AppNotification['kind'][], ref?: string, closed?: string) {
  resolveTaskNotifications(taskId, kinds, ref, closed)
  refreshBadge()
  emit('notify:changed', null)
}

/** 还显示“待处理”、但已经没有对应请求的审批 / 提问（应用重启、会话中断后留下的）：标为已取消，返回被改动的那些 */
export function closeStale(live: Set<string>, why: string): AppNotification[] {
  const list = closeStaleApprovals(live, why)
  if (list.length) {
    refreshBadge()
    emit('notify:changed', null)
  }
  return list
}

export function resolveRef(ref: string) {
  if (!resolveNotificationsByRef(ref)) return
  refreshBadge()
  emit('notify:changed', null)
}
