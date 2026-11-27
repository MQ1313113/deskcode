// 文件操作：预览 / 默认应用打开 / 在访达中显示 / 另存为 / 复制文件 / 分享到微信、飞书
import { Copy, Download, Eye, FolderOpen, Link2, MessageCircle, Package, Send, Share, SquareArrowOutUpRight } from 'lucide-react'
import type { ShareTarget } from '@shared/types'
import { api } from './api'
import { useStore } from './store'
import { copyText } from './utils'
import type { MenuItem } from './components/ui'

type Item = MenuItem & { onClick?: () => void }

const toast = (m: string) => useStore.getState().toast(m)
const isMac = () => useStore.getState().app.platform === 'darwin'
export const pasteKey = () => (isMac() ? '⌘V' : 'Ctrl+V')
export const revealLabel = () => (isMac() ? '在访达中显示' : '在资源管理器中显示')

export async function openDefault(path: string, taskId?: string) {
  const err = await api.files.open(path, taskId)
  if (err) toast(`无法用默认应用打开：${err}`)
}

export function revealFile(path: string, taskId?: string) {
  void api.files.reveal(path, taskId)
}

export async function saveFiles(paths: string[], taskId?: string) {
  if (!paths.length) return
  const r = await api.files.saveAs(paths, taskId)
  if (r.ok) toast(paths.length > 1 ? `已保存 ${r.count ?? paths.length} 个文件` : '已另存')
  else if (r.error) toast(`保存失败：${r.error}`)
}

export async function zipAndSave(paths: string[], taskId?: string) {
  if (!paths.length) return
  toast('正在打包…')
  const r = await api.files.zipSave(paths, taskId)
  if (r.ok) toast('已打包保存')
  else if (r.error) toast(`打包失败：${r.error}`)
}

export async function copyFiles(paths: string[], taskId?: string) {
  if (!paths.length) return
  const r = await api.files.copy(paths, taskId)
  if (r === 'files') toast(`文件已复制，到聊天窗口按 ${pasteKey()} 即可发送`)
  else if (r === 'path') toast('当前系统不支持复制文件本身，已复制文件路径')
  else toast('复制失败')
}

export function copyPaths(paths: string[]) {
  copyText(paths.join('\n'))
  toast(paths.length > 1 ? `已复制 ${paths.length} 个路径` : '已复制文件路径')
}

export async function shareFiles(paths: string[], target: ShareTarget, taskId?: string) {
  if (!paths.length) return
  if (target !== 'system' && paths.length > 1) toast('多个文件会先打包成一个 zip…')
  const r = await api.files.share(paths, target, taskId)
  if (target === 'system') {
    if (!r.ok) toast(r.error || '系统分享不可用')
    return
  }
  const app = target === 'wechat' ? '微信' : '飞书'
  if (r.copied === 'files') toast(r.launched ? `文件已复制，选好聊天后按 ${pasteKey()} 发送` : `文件已复制，但没能自动打开${app}，请手动打开后按 ${pasteKey()} 发送`)
  else if (r.copied === 'path') toast(`已复制文件路径${r.launched ? `并打开${app}` : ''}`)
  else toast(r.error || '分享失败')
}

/** 「分享 ▾」菜单 */
export function shareItems(paths: string[], taskId?: string): Item[] {
  const items: Item[] = [
    { value: 'wechat', label: '发到微信', hint: '复制文件并打开微信', icon: <MessageCircle size={14} className="ic-wechat" />, onClick: () => void shareFiles(paths, 'wechat', taskId) },
    { value: 'feishu', label: '发到飞书', hint: '复制文件并打开飞书', icon: <Send size={14} className="ic-feishu" />, onClick: () => void shareFiles(paths, 'feishu', taskId) }
  ]
  if (isMac()) {
    items.push({ value: 'd', label: '', divider: true })
    items.push({ value: 'system', label: '系统分享…', hint: '隔空投送、邮件、信息等', icon: <Share size={14} />, onClick: () => void shareFiles(paths, 'system', taskId) })
  } else items.push({ value: 'd', label: '', divider: true })
  items.push({ value: 'path', label: '复制文件路径', icon: <Link2 size={14} />, onClick: () => copyPaths(paths) })
  return items
}

/** 文件卡片的右键菜单 */
export function fileItems(path: string, opts: { taskId?: string; list?: string[]; noPreview?: boolean } = {}): Item[] {
  const { taskId, list } = opts
  const items: Item[] = []
  if (!opts.noPreview) items.push({ value: 'preview', label: '预览', icon: <Eye size={14} />, onClick: () => useStore.getState().openPreview(path, { taskId, list }) })
  items.push(
    { value: 'open', label: '用默认应用打开', icon: <SquareArrowOutUpRight size={14} />, onClick: () => void openDefault(path, taskId) },
    { value: 'reveal', label: revealLabel(), icon: <FolderOpen size={14} />, onClick: () => revealFile(path, taskId) },
    { value: 'd1', label: '', divider: true },
    { value: 'save', label: '另存为…', icon: <Download size={14} />, onClick: () => void saveFiles([path], taskId) },
    { value: 'copy', label: '复制文件', icon: <Copy size={14} />, onClick: () => void copyFiles([path], taskId) },
    { value: 'd2', label: '', divider: true },
    ...shareItems([path], taskId).filter((i) => !i.divider || i.value !== 'd')
  )
  return items
}

/** 多选文件的批量操作 */
export function batchItems(paths: string[], taskId?: string): Item[] {
  return [
    { value: 'save', label: `另存 ${paths.length} 个文件到…`, icon: <Download size={14} />, onClick: () => void saveFiles(paths, taskId) },
    { value: 'zip', label: '打包成 zip 另存…', icon: <Package size={14} />, onClick: () => void zipAndSave(paths, taskId) },
    { value: 'copy', label: '复制文件', icon: <Copy size={14} />, onClick: () => void copyFiles(paths, taskId) },
    { value: 'd', label: '', divider: true },
    ...shareItems(paths, taskId)
  ]
}
