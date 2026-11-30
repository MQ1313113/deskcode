// 项目：在本地新建文件夹或选择已有文件夹作为项目，侧栏按项目组织任务
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import * as store from './store'
import * as engine from './engine'
import { oplog } from './oplog'
import { loadShellEnv, run } from './claude'
import { detectGit } from './env'
import { claudeMdTemplate, projectNameError } from '@shared/projects'
import type { CreateProjectInput, CreateProjectResult, ProjectInfo, ProjectsState } from '@shared/types'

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
  const recent = new Map(store.recentProjects().map((p) => [p.path, p.lastUsed]))
  const mine: ProjectInfo[] = store.myProjects().map((p) => ({
    path: p.path,
    name: displayName(p.path),
    lastUsed: Math.max(recent.get(p.path) ?? 0, p.addedAt),
    trusted: engine.isTrusted(p.path),
    added: true,
    exists: isDir(p.path)
  }))
  return { mine, hidden: [...store.hiddenProjects()], names: { ...store.projectNames() }, defaultParent: defaultParent(), gitAvailable: await gitAvailable() }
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

export function removeProject(path: string): boolean {
  const name = displayName(path)
  store.removeProject(path)
  oplog('user', 'project.remove', { cwd: path, detail: `${name}（文件与会话记录均保留）` })
  return true
}

export function renameProject(path: string, name: string): boolean {
  const before = displayName(path)
  store.renameProject(path, name.trim() === basename(path) ? '' : name)
  oplog('user', 'project.rename', { cwd: path, detail: `${before} → ${displayName(path)}` })
  return true
}
