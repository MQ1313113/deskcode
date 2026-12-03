// 更新专用状态适配器，不读取 v0.3 store、Key、Token、代理或模型配置。
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { extrasDataDir } from './oplog'

let skippedVersion = ''
let loaded = false
export function getSettings() {
  if (!loaded) {
    loaded = true
    try {
      const file = join(extrasDataDir(), 'update-preferences.json')
      if (existsSync(file)) {
        const value = JSON.parse(readFileSync(file, 'utf8')).skippedVersion
        if (typeof value === 'string' && /^\d+\.\d+\.\d+[\w.+-]*$/.test(value) && value.length < 100) skippedVersion = value
      }
    } catch { /* 新配置损坏使用安全默认值 */ }
  }
  return { updateRepo: 'MQ1313113/deskcode', proxy: '', updateMirror: '', updateAutoMirror: true, updateMode: 'manual' as 'manual' | 'auto', autoCheckUpdate: false, skippedVersion }
}
export function patchSettings(patch: { skippedVersion: string }) {
  getSettings()
  skippedVersion = patch.skippedVersion
  const file = join(extrasDataDir(), 'update-preferences.json')
  const temp = file + '.tmp'
  writeFileSync(temp, JSON.stringify({ skippedVersion }), { mode: 0o600 })
  renameSync(temp, file)
}
interface UpdateNotice { id: string; ref?: string; handled: boolean; read: boolean }
const notices: UpdateNotice[] = []
export function allNotifications() { return notices.slice() }
export function patchNotification(id: string, patch: Partial<UpdateNotice>) { const notice = notices.find((n) => n.id === id); if (notice) Object.assign(notice, patch) }
export function notify(p: { kind: string; level: string; title: string; body: string; ref?: string }) {
  notices.push({ id: randomUUID(), ref: p.ref, handled: false, read: false })
  if (notices.length > 30) notices.shift()
}
export function refreshBadge() { /* 新工作台更新状态由独立面板展示，不操作旧站内信。 */ }
