// 项目：在本地新建文件夹或选择已有文件夹作为项目，侧栏按项目组织任务
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import * as store from './store'
import * as engine from './engine'
import { oplog } from './oplog'
import { loadShellEnv, run } from './claude'
import { detectGit } from './env'
import { relocateFolder, syncFolders } from './folders'
import { claudeMdTemplate, projectNameError } from '@shared/projects'
import { DEFAULT_PREFS, type CreateProjectInput, type CreateProjectResult, type ProjectInfo, type ProjectPrefs, type ProjectsState } from '@shared/types'
import { canWorktree } from './taskdir'

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}
const errMsg = (e: unknown) => {
  const err = e as NodeJS.ErrnoException
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return '没有权限在这个位置创建文件夹，请换一个位置'
  if (err?.code === 'EEXIST') return '这个位置已有同名文件夹'
  if (err?.code === 'ENOSPC') return '磁盘空间不足'
  return String(err?.message ?? e)
}

/** 新建项目的默认存放位置：上次用过的位置，否则 ~/Projects（纯英文路径、不在 iCloud 同步的「文稿」里） */
export function defaultParent(): string {
  const last = store.lastProjectParent()
  if (last && isDir(last)) return last
  return join(homedir(), 'Projects')
}

let gitCache: { ok: boolean; at: number } | null = null
async function gitAvailable(): Promise<boolean> {
  if (gitCache && Date.now() - gitCache.at < 60_000) return gitCache.ok
  const r = await detectGit().catch(() => ({ ok: false }))
  gitCache = { ok: r.ok, at: Date.now() }
  return r.ok
}

export const displayName = (path: string) => store.projectNames()[path] || basename(path) || path

export async function projectsState(): Promise<ProjectsState> {
  syncFolders() // 文件夹在访达 / 资源管理器里被改了名：先跟上
  const recent = new Map(store.recentProjects().map((p) => [p.path, p.lastUsed]))
  const mine: ProjectInfo[] = store.myProjects().map((p) => ({
    path: p.path,
    name: displayName(p.path),
    lastUsed: Math.max(recent.get(p.path) ?? 0, p.addedAt),
    trusted: engine.isTrusted(p.path),
    added: true,
    exists: isDir(p.path)
  }))
  // 文件夹已不在的项目（含只有任务、没手动添加过的）：侧栏显示提示，菜单里可「找到改名后的文件夹」
  const missing = new Set(mine.filter((p) => !p.exists).map((p) => p.path))
  for (const d of await engine.knownProjectDirs()) if (!missing.has(d.path) && !isDir(d.path)) missing.add(d.path)
  return { mine, hidden: [...store.hiddenProjects()], names: { ...store.projectNames() }, missing: [...missing], pinned: [...store.pinnedProjects()], order: [...store.projectOrder()], prefs: store.allProjectPrefs(), defaultParent: defaultParent(), gitAvailable: await gitAvailable() }
}

/** 新建任务页的项目下拉：我的项目 + 最近用过的目录 + Claude 会话里出现过的目录（不含已移除的） */
export async function recentProjects(): Promise<ProjectInfo[]> {
  const hidden = new Set(store.hiddenProjects())
  const mine = new Set(store.myProjects().map((p) => p.path))
  const map = new Map<string, number>()
  for (const p of store.myProjects()) map.set(p.path, p.addedAt)
  for (const p of store.recentProjects()) map.set(p.path, Math.max(map.get(p.path) ?? 0, p.lastUsed))
  for (const p of await engine.knownProjectDirs()) map.set(p.path, Math.max(map.get(p.path) ?? 0, p.lastUsed))
  return [...map.entries()]
    .filter(([path]) => !hidden.has(path) && existsSync(path))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([path, lastUsed]) => ({ path, name: displayName(path), lastUsed, trusted: engine.isTrusted(path), ...(mine.has(path) ? { added: true } : {}) }))
}

/** 新建文件夹前的检查：返回将创建的完整路径和错误说明 */
export function validateNew(parent: string, name: string): { path?: string; error?: string } {
  const nameErr = projectNameError(name)
  if (!parent) return { error: '请选择存放位置' }
  if (nameErr) return { error: nameErr }
  const path = join(resolve(parent), name)
  if (existsSync(parent) && !isDir(parent)) return { path, error: '存放位置不是文件夹，请重新选择' }
  if (existsSync(path)) return { path, error: isDir(path) ? '这里已有同名文件夹。可以换个名字，或切换到「使用已有文件夹」直接添加它' : '这里已有同名文件，请换个名字' }
  return { path }
}

export async function createProject(inp: CreateProjectInput): Promise<CreateProjectResult> {
  if (inp.mode === 'existing') {
    if (!inp.path) return { ok: false, error: '请选择文件夹' }
    const path = resolve(inp.path)
    if (!isDir(path)) return { ok: false, error: '文件夹不存在或无法访问' }
    const name = inp.name === undefined ? undefined : inp.name.trim() === basename(path) ? '' : inp.name
    const already = store.addProject(path, { name })
    if (inp.trust && !engine.isTrusted(path)) {
      store.trustPath(path)
      oplog('user', 'project.trust', { cwd: path })
    }
    if (!already) oplog('user', 'project.add', { cwd: path, detail: displayName(path) })
    return { ok: true, path, already }
  }

  const parent = resolve(inp.parent || defaultParent())
  const name = inp.name ?? ''
  const v = validateNew(parent, name)
  if (v.error || !v.path) return { ok: false, error: v.error }
  const path = v.path
  try {
    mkdirSync(parent, { recursive: true })
    mkdirSync(path)
  } catch (e) {
    return { ok: false, error: `创建文件夹失败：${errMsg(e)}` }
  }
  const warnings: string[] = []
  if (inp.claudeMd) {
    try {
      writeFileSync(join(path, 'CLAUDE.md'), claudeMdTemplate(name, inp.intro ?? ''), 'utf8')
    } catch (e) {
      warnings.push(`CLAUDE.md 创建失败：${errMsg(e)}`)
    }
  }
  if (inp.git) {
    const env = await loadShellEnv()
    const r = await run('git', ['init'], { cwd: path, env, timeout: 20000 })
    if (r.code !== 0) warnings.push(`Git 仓库初始化失败：${(r.stderr || r.error || '未知错误').trim().slice(0, 200)}`)
  }
  // 文件夹是你刚在 DeskCode 里建的、里面没有别人的文件：直接信任，开始任务时不再弹确认
  store.trustPath(path)
  store.addProject(path, { created: true })
  store.setLastProjectParent(parent)
  const failed = (k: string) => warnings.some((w) => w.startsWith(k))
  const extras = [inp.git && !failed('Git') && 'Git 仓库', inp.claudeMd && !failed('CLAUDE.md') && 'CLAUDE.md'].filter(Boolean).join('、')
  oplog('user', 'project.create', { cwd: path, detail: `${name}${extras ? ` · 同时创建：${extras}` : ''}` })
  return { ok: true, path, warnings }
}

export async function removeProject(path: string): Promise<boolean> {
  const name = displayName(path)
  // 子文件夹里开始的任务归在这个项目下：一起不再显示（不然移除后它们会按各自的子文件夹冒出来）
  const subs = new Set<string>()
  for (const t of await engine.listTasks()) if (t.home === path && t.cwd !== path && !t.project) subs.add(t.cwd)
  store.removeProject(path)
  store.hideFolders([...subs])
  // 从别的项目移进来的任务：回到它们所在文件夹的项目，不跟着一起隐藏
  let back = 0
  for (const m of Object.values(store.allTaskMeta())) {
    if (m.project !== path) continue
    store.upsertTaskMeta(m.id, { project: undefined })
    back++
  }
  oplog('user', 'project.remove', { cwd: path, detail: `${name}（文件与会话记录均保留）${back ? `；移进来的 ${back} 个任务回到原来的项目` : ''}${subs.size ? `；子文件夹 ${[...subs].map((s) => basename(s)).join('、').slice(0, 200)} 一起不再显示` : ''}` })
  return true
}

/** 项目里新建任务的默认设置（工作文件夹方式、记忆方式） */
export function setPrefs(path: string, p: Partial<ProjectPrefs>): { ok: boolean; prefs?: ProjectPrefs; error?: string } {
  if (typeof path !== 'string' || !path) return { ok: false, error: '无效的项目' }
  const patch: Partial<ProjectPrefs> = {}
  if (p?.dir !== undefined) {
    if (!['folder', 'worktree', 'shared'].includes(p.dir)) return { ok: false, error: '无效的工作文件夹方式' }
    patch.dir = p.dir
  }
  if (p?.memory !== undefined) {
    if (!['project', 'task', 'off'].includes(p.memory)) return { ok: false, error: '无效的记忆方式' }
    patch.memory = p.memory
  }
  const before = store.projectPrefs(path)
  const prefs = store.setProjectPrefs(path, patch)
  const L = { folder: '每个任务一个专属文件夹', worktree: '每个任务一个独立 Git 副本', shared: '直接用项目文件夹' } as const
  const M = { project: '按项目记忆', task: '按任务记忆', off: '不记忆' } as const
  oplog('user', 'project.prefs', { cwd: path, detail: `${displayName(path)}：新任务 ${L[before.dir]} → ${L[prefs.dir]}；${M[before.memory]} → ${M[prefs.memory]}` })
  return { ok: true, prefs }
}
/** 这个项目能不能给任务建独立 Git 副本（不能时写明原因） */
export const dirOptions = async (path: string) => ({ worktree: await canWorktree(path) })
export const defaultPrefs = (): ProjectPrefs => ({ ...DEFAULT_PREFS })

export function pinProject(path: string, on: boolean): boolean {
  if (typeof path !== 'string' || !path) return false
  store.setProjectPinned(path, !!on)
  oplog('user', on ? 'project.pin' : 'project.unpin', { cwd: path, detail: displayName(path) })
  return true
}

/** 拖动调整项目顺序：传入侧栏里全部项目的新顺序 */
export function reorderProjects(list: string[]): boolean {
  if (!Array.isArray(list)) return false
  store.setProjectOrder(list.filter((p) => typeof p === 'string' && p))
  oplog('user', 'project.reorder', { detail: list.slice(0, 12).map((p) => displayName(p)).join(' · ') })
  return true
}

// ---------- 项目说明（项目文件夹里的 CLAUDE.md） ----------
const NOTE_MAX = 512 * 1024
/** 已有的 CLAUDE.md（根目录优先，其次 .claude/CLAUDE.md）；都没有时用根目录的 CLAUDE.md */
function noteFile(dir: string): string {
  const a = join(dir, 'CLAUDE.md')
  const b = join(dir, '.claude', 'CLAUDE.md')
  return !existsSync(a) && existsSync(b) ? b : a
}
export function readNote(dir: string): { ok: boolean; file?: string; exists?: boolean; text?: string; error?: string } {
  if (typeof dir !== 'string' || !isDir(dir)) return { ok: false, error: '项目文件夹不存在' }
  const file = noteFile(dir)
  if (!existsSync(file)) return { ok: true, file, exists: false, text: '' }
  try {
    if (statSync(file).size > NOTE_MAX) return { ok: false, file, exists: true, error: 'CLAUDE.md 太大（超过 512 KB），请用编辑器打开修改' }
    return { ok: true, file, exists: true, text: readFileSync(file, 'utf8') }
  } catch (e) {
    return { ok: false, file, exists: true, error: `读取失败：${errMsg(e)}` }
  }
}
export function writeNote(dir: string, text: string): { ok: boolean; file?: string; reloaded?: number; error?: string } {
  if (typeof dir !== 'string' || !isDir(dir)) return { ok: false, error: '项目文件夹不存在' }
  if (typeof text !== 'string') return { ok: false, error: '内容无效' }
  if (Buffer.byteLength(text, 'utf8') > NOTE_MAX) return { ok: false, error: '内容太长（超过 512 KB）' }
  const file = noteFile(dir)
  const existed = existsSync(file)
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.deskcode-tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    return { ok: false, file, error: err?.code === 'EACCES' || err?.code === 'EPERM' ? '没有权限写入这个文件夹' : `保存失败：${errMsg(e)}` }
  }
  const reloaded = engine.reloadProjectNote(dir)
  oplog('user', 'project.instructions', { cwd: dir, detail: `${displayName(dir)} · ${existed ? '更新' : '新建'} ${file.slice(dir.length + 1)}（${text.length} 字）` })
  return { ok: true, file, reloaded }
}

export function renameProject(path: string, name: string): boolean {
  const before = displayName(path)
  store.renameProject(path, name.trim() === basename(path) ? '' : name)
  oplog('user', 'project.rename', { cwd: path, detail: `${before} → ${displayName(path)}` })
  return true
}

/** 项目文件夹不见了、又没能自动认出改名：用户手动指定改名后的文件夹 */
export function relocateProject(from: string, to: string): { ok: boolean; path?: string; name?: string; error?: string } {
  const r = relocateFolder(from, resolve(to))
  return r.ok && r.move ? { ok: true, path: r.move.to, name: displayName(r.move.to) } : { ok: false, error: r.error }
}
