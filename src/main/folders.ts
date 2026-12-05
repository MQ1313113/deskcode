// 项目文件夹在访达 / 资源管理器里被手动改名后，左侧列表自动跟上。
// 做法：记下每个项目文件夹的磁盘身份（设备号 + 文件编号 + 创建时间，改名时都不变）；
// 某个项目的文件夹不见了，就在它原来的上级文件夹里找身份相同的文件夹——找到即视为改名。
// 只改 DeskCode 自己的数据（项目列表、任务归属、服务面板、产出记录…），不动 Claude Code 的会话文件：
// 历史会话按「改名记录」映射到新文件夹，继续对话时直接在新文件夹里 resume（Claude Code 按会话 ID 查找记录）。
import { existsSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import * as store from './store'
import type { FolderMove } from './store'
import { trustedByClaudeCode } from './claude'
import { oplog } from './oplog'
import { notify } from './notify'
import { isAbsPath } from '@shared/files'

export type { FolderMove }

const isWin = process.platform === 'win32'

/** 比较用的形式：Unicode NFC；Windows 不分大小写、两种分隔符等价 */
function cmpForm(p: string): string {
  let s = p.normalize('NFC')
  if (isWin || /^[A-Za-z]:/.test(s)) s = s.replace(/\\/g, '/').toLowerCase()
  return s.replace(/\/+$/, '')
}

/** p 在 root（含 root 本身）下时返回相对 root 的尾部（以分隔符开头，或为空串）；否则 null */
export function suffixUnder(p: string, root: string): string | null {
  if (!p || !root) return null
  const P = p.normalize('NFC')
  const R = root.normalize('NFC').replace(/[\\/]+$/, '')
  const a = cmpForm(P)
  const b = cmpForm(R)
  if (!b || b.length !== R.length) return null // 根目录不参与；大小写转换改变了长度的罕见情况也不处理
  if (a === b) return ''
  if (!a.startsWith(b + '/')) return null
  return P.slice(R.length)
}

/** from 下的路径换成 to 下对应的路径；不在 from 下返回 null */
export function replacePrefix(p: string, from: string, to: string): string | null {
  const s = suffixUnder(p, from)
  return s === null ? null : to.replace(/[\\/]+$/, '') + s
}

/** 按改名记录（时间先后）把路径映射到现在的位置；createdAt：会话开始时间，晚于改名的会话不映射 */
export function mapMoved(p: string, createdAt?: number): string {
  return walk(p, createdAt).path
}
/** 映射时经过的改名记录（继续旧会话时告诉 Claude 文件夹改名了） */
export function movesOf(p: string, createdAt?: number): FolderMove[] {
  return walk(p, createdAt).used
}
function walk(p: string, createdAt?: number): { path: string; used: FolderMove[] } {
  const moves = store.folderMoves()
  const used: FolderMove[] = []
  if (!p || !moves.length) return { path: p, used }
  let cur = p
  for (const m of moves) {
    if (createdAt && createdAt >= m.at) continue
    const r = replacePrefix(cur, m.from, m.to)
    if (r !== null) {
      cur = r
      used.push(m)
    }
  }
  return { path: cur, used }
}

/** 渲染进程传来的文件路径（历史记录 / 产出里的旧路径）：原路径不在了就换到改名后的位置 */
export function resolveFile(p: string): string {
  if (typeof p !== 'string' || !p || !isAbsPath(p) || !store.folderMoves().length) return p
  try {
    if (existsSync(p)) return p
  } catch {
    return p
  }
  const m = mapMoved(p)
  return m !== p && existsSync(m) ? m : p
}

// ---------- 识别改名 ----------
function idOf(p: string): string | null {
  try {
    const st = statSync(p, { bigint: true })
    if (!st.isDirectory() || st.ino === 0n) return null
    // 创建时间：防止文件夹删掉后文件编号被新文件夹复用而误认
    return `${st.dev}:${st.ino}:${st.birthtimeMs > 0n ? st.birthtimeMs : 0n}`
  } catch {
    return null
  }
}

type Listener = (m: FolderMove, how: 'auto' | 'manual') => void
const listeners: Listener[] = []
/** 文件夹改名后（数据已迁移）：运行中的会话、服务面板等各自跟进 */
export const onFolderMoved = (fn: Listener) => void listeners.push(fn)
/** 有项目文件夹不见了 / 又回来了（例如被移到别的上级文件夹，自动认不出）：界面刷新提示 */
let missingKey = ''
let onMissing: () => void = () => undefined
export const onMissingChanged = (fn: () => void) => void (onMissing = fn)

let taskDirs: () => string[] = () => []
/** 任务列表里出现过的项目目录（含终端里用过的） */
export const setTaskDirs = (fn: () => string[]) => void (taskDirs = fn)

const idCheckedAt = new Map<string, number>()
const fruitless = new Map<string, number>() // 上级文件夹 → 上次没找到时它的修改时间（没变就不再扫）
let syncing = false

/** 检查所有项目文件夹；认出改名就迁移数据，返回本次认出的改名 */
export function syncFolders(): FolderMove[] {
  if (syncing) return []
  syncing = true
  try {
    const paths = new Set<string>()
    for (const p of store.myProjects()) paths.add(p.path)
    for (const p of store.recentProjects()) paths.add(p.path)
    for (const p of store.hiddenProjects()) paths.add(p)
    for (const p of taskDirs()) paths.add(p)
    return detect(paths)
  } catch (e) {
    console.warn('[folders] 检查失败', e)
    return []
  } finally {
    syncing = false
  }
}

function detect(paths: Set<string>): FolderMove[] {
  const ids = store.folderIds()
  const now = Date.now()
  const missing = new Map<string, string[]>() // 上级文件夹 → 不见了的项目文件夹
  const gone: string[] = []
  for (const p of paths) {
    if (!p || !isAbsPath(p)) continue
    if (existsSync(p)) {
      if (!ids[p] || now - (idCheckedAt.get(p) ?? 0) > 60_000) {
        idCheckedAt.set(p, now)
        const id = idOf(p)
        if (id) store.setFolderId(p, id)
      }
      continue
    }
    gone.push(p)
    if (!ids[p]) continue
    const par = dirname(p)
    if (!par || par === p) continue
    if (!missing.has(par)) missing.set(par, [])
    missing.get(par)!.push(p)
  }
  const found: { from: string; to: string }[] = []
  for (const [par, list] of missing) {
    let mt = 0
    try {
      mt = statSync(par).mtimeMs
    } catch {
      continue // 上级文件夹也不在了（整体移走 / 删除）：只能手动指定
    }
    if (fruitless.get(par) === mt) continue
    let entries: Dirent[] = []
    try {
      entries = readdirSync(par, { withFileTypes: true })
    } catch {
      continue
    }
    const want = new Map<string, string>()
    for (const p of list) want.set(ids[p], p)
    for (const e of entries.slice(0, 5000)) {
      if (!want.size) break
      if (!e.isDirectory()) continue
      const q = join(par, e.name)
      if (paths.has(q) && ids[q] && !want.has(ids[q])) continue // 本来就是另一个项目
      const id = idOf(q)
      const from = id ? want.get(id) : undefined
      if (!from) continue
      found.push({ from, to: q })
      want.delete(id!)
    }
    if (want.size) fruitless.set(par, mt)
    else fruitless.delete(par)
  }
  const moves = found.map((f) => applyMove(f.from, f.to, 'auto'))
  const key = gone.filter((p) => !found.some((f) => f.from === p)).sort().join('\n')
  if (key !== missingKey) {
    missingKey = key
    onMissing()
  }
  return moves
}

function applyMove(from: string, to: string, how: 'auto' | 'manual'): FolderMove {
  const oldName = store.projectNames()[from] || basename(from) || from
  const keepTrust = store.isTrustedByApp(from) || trustedByClaudeCode(from)
  store.applyFolderMove(from, to, (p) => replacePrefix(p, from, to), keepTrust)
  const m = store.folderMoves().at(-1)!
  idCheckedAt.delete(from)
  for (const fn of listeners) {
    try {
      fn(m, how)
    } catch (e) {
      console.warn('[folders] 改名后续处理失败', e)
    }
  }
  const newName = basename(to) || to
  oplog(how === 'auto' ? 'system' : 'user', 'project.folder_renamed', { cwd: to, detail: `${oldName} → ${newName} · ${from} → ${to}${how === 'auto' ? '（自动识别）' : '（手动指定）'}` })
  notify({ kind: 'system', level: 'normal', title: '项目文件夹已改名', body: `「${oldName}」→「${newName}」，左侧列表和历史任务已跟着更新` })
  return m
}

/** 自动没认出来时（例如改名前还没装这个版本、或连上级文件夹一起改了）：手动指定改名后的文件夹 */
export function relocateFolder(from: string, to: string): { ok: boolean; error?: string; move?: FolderMove } {
  if (!from || !to) return { ok: false, error: '请选择文件夹' }
  if (suffixUnder(to, from) !== null || suffixUnder(from, to) !== null) return { ok: false, error: '请选择改名后的那个文件夹（不能是原位置本身、它的上级或子文件夹）' }
  if (existsSync(from)) return { ok: false, error: '原来的文件夹还在，不需要重新指定' }
  try {
    if (!statSync(to).isDirectory()) return { ok: false, error: '请选择一个文件夹' }
  } catch {
    return { ok: false, error: '文件夹不存在或无法访问' }
  }
  const id = idOf(to)
  if (id) store.setFolderId(to, id)
  return { ok: true, move: applyMove(from, to, 'manual') }
}
