import type { ImageAttachment } from '@shared/types'

export function relTime(ts: number): string {
  const d = Date.now() - ts
  if (d < 45_000) return '刚刚'
  if (d < 3_600_000) return `${Math.max(1, Math.round(d / 60_000))} 分钟`
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)} 小时`
  if (d < 86_400_000 * 30) return `${Math.round(d / 86_400_000)} 天`
  if (d < 86_400_000 * 365) return `${Math.round(d / (86_400_000 * 30))} 个月`
  return `${Math.round(d / (86_400_000 * 365))} 年`
}

/** “3 分钟前”；不足一分钟就是“刚刚” */
export function ago(ts: number): string {
  const r = relTime(ts)
  return r === '刚刚' ? r : `${r}前`
}

export function fmtTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function fmtDuration(ms?: number): string {
  if (!ms && ms !== 0) return ''
  ms = Math.max(0, Math.round(ms))
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`
  const m = Math.floor(s / 60)
  return `${m}m ${Math.round(s % 60)}s`
}

export function baseName(p: string): string {
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || p
}

/** 把绝对路径显示成相对 cwd 的短路径 */
export function shortPath(p: string | undefined, cwd?: string): string {
  if (!p) return ''
  if (cwd && p.startsWith(cwd)) {
    const r = p.slice(cwd.length).replace(/^[\\/]+/, '')
    return r || '.'
  }
  return p
}

export function homeShort(p: string, home: string): string {
  if (home && p.startsWith(home)) return '~' + p.slice(home.length)
  return p
}

export function fileToAttachment(file: File): Promise<ImageAttachment & { preview: string }> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onerror = () => reject(fr.error)
    fr.onload = () => {
      const url = String(fr.result)
      const m = /^data:([^;]+);base64,(.*)$/.exec(url)
      if (!m) return reject(new Error('无法读取图片'))
      resolve({ mediaType: m[1], data: m[2], name: file.name, preview: url })
    }
    fr.readAsDataURL(file)
  })
}

let audioCtx: AudioContext | null = null
/** 强提醒提示音：两声短促的提示 */
export function beep(strong = true) {
  try {
    audioCtx ??= new AudioContext()
    const ctx = audioCtx
    const t0 = ctx.currentTime
    const tones = strong ? [880, 1175] : [740]
    tones.forEach((f, i) => {
      const o = ctx.createOscillator()
      const g = ctx.createGain()
      o.type = 'sine'
      o.frequency.value = f
      g.gain.setValueAtTime(0.0001, t0 + i * 0.16)
      g.gain.exponentialRampToValueAtTime(0.18, t0 + i * 0.16 + 0.02)
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.16 + 0.15)
      o.connect(g).connect(ctx.destination)
      o.start(t0 + i * 0.16)
      o.stop(t0 + i * 0.16 + 0.16)
    })
  } catch {
    /* ignore */
  }
}

export function copyText(t: string) {
  void navigator.clipboard?.writeText(t)
}

export function isBroadDir(p: string, home: string): boolean {
  const n = p.replace(/[\\/]+$/, '')
  if (!n || /^[A-Za-z]:$/.test(n)) return true
  if (n === home.replace(/[\\/]+$/, '')) return true
  return ['/Users', '/home', '/Library', '/System', '/usr', '/etc', '/var', 'C:\\Users', 'C:\\Windows'].some((x) => n.toLowerCase() === x.toLowerCase())
}

export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')

/** 在终端里恢复该会话的命令 */
export function resumeCommand(platform: string, cwd: string, id: string): string {
  if (platform === 'win32') return `cd /d "${cwd}" && claude --resume ${id}`
  return `cd '${cwd.replace(/'/g, `'\\''`)}' && claude --resume ${id}`
}
/** 在终端里进入项目目录 */
export function cdCommand(platform: string, cwd: string): string {
  if (platform === 'win32') return `cd /d "${cwd}"`
  return `cd '${cwd.replace(/'/g, `'\\''`)}'`
}

const ACTIONS: Record<string, string> = {
  'task.create': '创建任务',
  'message.send': '发送消息',
  'permission.request': '请求授权',
  'permission.allow': '允许操作',
  'permission.allow_always': '始终允许',
  'permission.deny': '拒绝操作',
  'task.interrupt': '中断任务',
  'task.mode': '切换权限模式',
  'task.model': '切换模型',
  'task.rename': '重命名任务',
  'task.pin': '置顶任务',
  'task.move': '移动任务',
  'task.continue_in_project': '在项目文件夹里继续',
  'task.unpin': '取消置顶',
  'task.archive': '归档任务',
  'task.unarchive': '取消归档',
  'task.delete': '删除任务',
  'task.dir': '建立工作文件夹',
  'task.memory': '修改任务的记忆方式',
  'task.organize': '一键整理任务文件夹',
  'task.organize.item': '整理任务文件夹（明细）',
  'task.organize.undo': '撤销一键整理',
  'task.organize.fail': '整理任务文件夹失败',
  'memory.clear': '清空记忆',
  'memory.copy': '复制项目记忆给任务',
  'memory.carry': '项目记忆跟随文件夹改名',
  'memory.guard': '拦下写入别处的记忆',
  'project.prefs': '修改项目的任务与记忆设置',
  'task.error': '任务异常',
  'project.trust': '信任目录',
  'project.create': '新建项目',
  'project.add': '添加项目',
  'project.remove': '移除项目',
  'project.rename': '重命名项目',
  'project.folder_renamed': '项目文件夹改名',
  'project.pin': '置顶项目',
  'project.unpin': '取消置顶项目',
  'project.reorder': '调整项目顺序',
  'project.instructions': '编辑项目说明',
  'settings.change': '修改设置',
  'oplog.export': '导出记录',
  'app.start': '应用启动',
  'app.quit': '应用退出',
  'session.init': '会话已建立',
  'turn.done': '本轮完成',
  'turn.error': '本轮失败',
  'turn.interrupted': '本轮被中断',
  'env.login.start': '发起登录',
  'env.install.claude': '安装 Claude Code',
  'env.install.git': '安装 Git',
  'notify.approval': '提醒：待确认',
  'notify.question': '提醒：待回答',
  'notify.done': '提醒：任务完成',
  'notify.error': '提醒：任务出错',
  'notify.system': '系统提醒',
  'notify.remove': '删除站内信',
  'update.check': '检查更新',
  'update.check.fail': '检查更新失败',
  'update.uptodate': '已是最新版本',
  'update.found': '发现新版本',
  'update.download.start': '开始下载更新',
  'update.download.verified': '更新包校验',
  'update.download.done': '更新包就绪',
  'update.download.fail': '下载更新失败',
  'update.download.cancel': '取消下载更新',
  'update.install': '重启并更新',
  'update.installed': '更新完成',
  'update.install.fail': '更新未完成',
  'update.skip': '跳过此版本',
  'update.openPage': '打开发布页',
  'file.show': '展示文件',
  'file.open.intercept': '拦截外部打开，改为应用内预览',
  'file.open': '用默认应用打开文件',
  'file.reveal': '在文件夹中显示',
  'file.saveAs': '另存文件',
  'file.zip': '打包另存',
  'file.copy': '复制文件',
  'file.share.wechat': '分享到微信',
  'file.share.feishu': '分享到飞书',
  'file.share.system': '系统分享',
  'app.quit.cancel': '取消退出',
  'service.add': '添加服务',
  'service.update': '修改服务',
  'service.remove': '删除服务',
  'service.start': '启动服务',
  'service.ready': '服务已就绪',
  'service.stop': '停止服务',
  'service.stopped': '服务已停止',
  'service.crash': '服务异常退出',
  'service.exit': '服务已退出',
  'service.restart': '重启服务',
  'service.input': '向服务输入',
  'service.interrupt': '向服务发送 Ctrl+C',
  'service.keep': '退出时保持服务运行',
  'service.adopt': '重新接管服务',
  'service.saveLog': '保存服务日志',
  'service.bg.start': '后台命令开始',
  'service.bg.end': '后台命令结束',
  'service.bg.stop': '停止后台命令'
}

export function actionLabel(a: string): string {
  if (ACTIONS[a]) return ACTIONS[a]
  if (a.startsWith('tool.')) return `调用 ${a.slice(5)}`
  return a
}
