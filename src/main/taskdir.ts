// 每个任务自己的工作文件夹和记忆：
// - 工作文件夹：在项目文件夹里给任务建一个专属文件夹（或独立的 Git 副本），任务只在里面读写，互不混在一起。
// - 记忆：Claude 自己记的记忆（自动记忆）可以按项目共用、按任务单独一份，或者不记。
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { loadShellEnv, run } from './claude'
import { dataDir } from './store'
import type { MemoryFile } from '@shared/types'

const isDir = (p: string | undefined) => {
  try {
    return !!p && existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}
const real = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

// ---------- 专属文件夹 ----------
/** 标题里不适合做文件夹名的字符去掉，空白换成短横线，最多 20 个字 */
export function slugOf(title: string): string {
  const s = [...String(title || '').replace(/[\\/:*?"<>|\u0000-\u001f#%&{}$!'`@+=^~;,()[\]]/g, ' ').trim().replace(/\s+/g, '-').replace(/^[.-]+|[.-]+$/g, '')].slice(0, 20).join('')
  return s.replace(/^[.-]+|[.-]+$/g, '') || '任务'
}
/**
 * 项目里还没被占用的专属文件夹名：标题 + 任务编号前几位。
 * again = 整理过又撤销的任务再次整理：它以前的专属文件夹（里面有文件所以撤销时保留了）名字里带着自己的编号，直接接着用。
 */
export function uniqueFolderName(project: string, title: string, id: string, again = false): string {
  const base = slugOf(title)
  const tail = String(id || '').replace(/[^a-zA-Z0-9]/g, '')
  for (const n of [4, 6, 8, 12]) {
    const name = `${base}-${tail.slice(0, n) || 'x'}`
    if ((again && n === 4) || !existsSync(join(project, name))) return name
  }
  return `${base}-${tail.slice(0, 8)}-${Date.now().toString(36)}`
}

/** 向上找包含这个文件夹的 Git 仓库根目录；没有返回空 */
export function gitRootOf(dir: string): string {
  let cur = resolve(dir)
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(cur, '.git'))) return cur
    const up = dirname(cur)
    if (up === cur) break
    cur = up
  }
  return ''
}
/** 这个项目文件夹本身是不是 Git 仓库的根、并且至少有一次提交（才能建独立副本） */
export async function canWorktree(project: string): Promise<{ ok: boolean; why?: string }> {
  if (!existsSync(join(project, '.git'))) return { ok: false, why: '这个项目不是 Git 仓库（文件夹里没有 .git）' }
  const env = await loadShellEnv()
  const top = await run('git', ['rev-parse', '--show-toplevel'], { cwd: project, env, timeout: 15000 })
  if (top.code !== 0) return { ok: false, why: top.error === 'ENOENT' || /ENOENT/.test(top.error ?? '') ? '没有找到 Git，请先安装' : '这个项目不是可用的 Git 仓库' }
  if (real(top.stdout.trim()) !== real(project)) return { ok: false, why: '这个项目文件夹不是 Git 仓库的最上层目录' }
  const head = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: project, env, timeout: 15000 })
  if (head.code !== 0) return { ok: false, why: '这个 Git 仓库还没有任何提交' }
  return { ok: true }
}
/** 把专属文件夹的名字写进仓库的 .git/info/exclude（只在本机生效、不会进提交），避免它们一直出现在「未跟踪的文件」里 */
export function excludeInGit(project: string, name: string) {
  try {
    const gitDir = join(project, '.git')
    if (!statSync(gitDir).isDirectory()) return
    mkdirSync(join(gitDir, 'info'), { recursive: true })
    const f = join(gitDir, 'info', 'exclude')
    const cur = existsSync(f) ? readFileSync(f, 'utf8') : ''
    const line = `/${name}/`
    if (cur.split(/\r?\n/).includes(line)) return
    appendFileSync(f, `${cur && !cur.endsWith('\n') ? '\n' : ''}${line}\n`)
  } catch {
    /* 写不进去不影响使用 */
  }
}
export interface TaskDirResult {
  cwd: string
  mode: 'folder' | 'worktree'
  branch?: string
  /** 没能按你选的方式建时的说明（例如改用了专属文件夹） */
  warning?: string
}
/** 在项目里给任务建专属文件夹（或独立副本）。独立副本建不了时改用专属文件夹，并写明原因 */
export async function createTaskDir(project: string, want: 'folder' | 'worktree', title: string, id: string): Promise<TaskDirResult> {
  if (!isDir(project)) throw new Error(`项目文件夹不存在：${project}`)
  const name = uniqueFolderName(project, title, id)
  const cwd = join(project, name)
  let warning: string | undefined
  if (want === 'worktree') {
    const can = await canWorktree(project)
    if (can.ok) {
      const env = await loadShellEnv()
      const branch = `deskcode/${slugOf(title).toLowerCase()}-${String(id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 4)}`
      const r = await run('git', ['worktree', 'add', '-b', branch, cwd], { cwd: project, env, timeout: 60000 })
      if (r.code === 0 && isDir(cwd)) {
        excludeInGit(project, name)
        return { cwd, mode: 'worktree', branch }
      }
      warning = `独立副本没建成（${(r.stderr || r.error || '未知错误').trim().split('\n').slice(-1)[0].slice(0, 160)}），已改用专属文件夹`
    } else warning = `${can.why}，已改用专属文件夹`
  }
  mkdirSync(cwd, { recursive: false })
  excludeInGit(project, name)
  return { cwd, mode: 'folder', warning }
}
/** 撤销时：专属文件夹是空的就删掉，里面有东西不动 */
export function removeIfEmpty(dir: string) {
  try {
    if (isDir(dir) && !readdirSync(dir).length) rmdirSync(dir)
  } catch {
    /* ignore */
  }
}

// ---------- 记忆 ----------
const configDir = (env: Record<string, string | undefined>) => env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
/** Claude Code 给这个项目文件夹用的记忆位置（它自己的默认位置：按 Git 仓库根目录或文件夹路径起名） */
export function projectMemoryDir(project: string, env: Record<string, string | undefined> = {}): string {
  const root = real(gitRootOf(project) || project)
  const key = root.replace(/[^a-zA-Z0-9]/g, '-')
  if (key.length > 200) return join(dataDir(), 'memory', 'projects', createHash('sha1').update(root).digest('hex').slice(0, 12))
  return join(configDir(env), 'projects', key, 'memory')
}
/** 一个任务单独一份的记忆放在 DeskCode 自己的数据目录里（不在项目文件夹里，也不会进 Git） */
export const taskMemoryDir = (taskId: string) => join(dataDir(), 'memory', 'tasks', String(taskId).replace(/[^a-zA-Z0-9_-]/g, ''))
/** 路径还不存在时，也把它最近的、已经存在的上级文件夹的真实路径（去掉软链接）算进去 */
function realish(p: string): string {
  const rest: string[] = []
  let cur = resolve(p)
  for (let i = 0; i < 60 && !existsSync(cur); i++) {
    const up = dirname(cur)
    if (up === cur) break
    rest.unshift(basename(cur))
    cur = up
  }
  return join(real(cur), ...rest)
}
const slashed = (p: string) => {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}
/** 两个路径是不是同一个位置（不区分末尾的斜杠，会去掉软链接） */
export const samePlace = (a: string, b: string) => slashed(realish(a)) === slashed(realish(b))
/** 某个路径是不是在“记忆文件夹”里（Claude Code 的项目记忆 projects/xxx/memory，或 DeskCode 的任务记忆）；是的话返回它所在的那个记忆文件夹 */
export function memoryZoneOf(file: string, env: Record<string, string | undefined> = {}): string | null {
  const f = slashed(realish(file))
  const mine = slashed(realish(join(dataDir(), 'memory'))) + '/'
  if (f.startsWith(mine)) {
    const parts = f.slice(mine.length).split('/')
    return mine + parts.slice(0, parts[0] === 'tasks' || parts[0] === 'projects' ? 2 : 1).join('/')
  }
  const proj = slashed(realish(join(configDir(env), 'projects'))) + '/'
  if (f.startsWith(proj)) {
    const parts = f.slice(proj.length).split('/')
    if (parts.length >= 3 && parts[1] === 'memory') return proj + parts[0] + '/memory'
  }
  return null
}
/** 项目文件夹改了名：Claude Code 按路径给项目记忆起名，名字一变就找不到原来的记忆了。把原来的那份复制到新名字下（已有的同名文件不覆盖），返回复制的文件数 */
export function carryProjectMemory(from: string, to: string, env: Record<string, string | undefined> = {}): number {
  if (!isDir(to)) return 0
  const top = gitRootOf(to)
  if (top && !samePlace(top, to)) return 0 // 在更大的 Git 仓库里面：记忆跟着仓库根目录，改名不影响
  const key = slashedKey(realish(from))
  if (!key || key.length > 200) return 0
  const old = join(configDir(env), 'projects', key, 'memory')
  const now = projectMemoryDir(to, env)
  if (samePlace(old, now)) return 0
  return copyMemory(old, now)
}
const slashedKey = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-')
export function listMemory(dir: string): MemoryFile[] {
  const out: MemoryFile[] = []
  const walk = (d: string, rel: string, depth: number) => {
    let names: string[] = []
    try {
      names = readdirSync(d)
    } catch {
      return
    }
    for (const n of names) {
      const p = join(d, n)
      try {
        const st = statSync(p)
        if (st.isDirectory()) {
          if (depth < 2) walk(p, rel + n + '/', depth + 1)
        } else out.push({ name: rel + n, size: st.size, mtime: st.mtimeMs })
      } catch {
        /* ignore */
      }
    }
  }
  if (dir && isDir(dir)) walk(dir, '', 0)
  // 索引文件排最前，其余按修改时间新的在前
  return out.sort((a, b) => (a.name === 'MEMORY.md' ? -1 : b.name === 'MEMORY.md' ? 1 : b.mtime - a.mtime)).slice(0, 300)
}
export const countMemory = (dir: string) => listMemory(dir).length
/** 读一份记忆文件（只允许读记忆文件夹里的，最多 256 KB） */
export function readMemoryFile(dir: string, name: string): { ok: boolean; text?: string; error?: string } {
  const p = resolve(dir, name)
  if (!p.startsWith(resolve(dir) + '/') && !p.startsWith(resolve(dir) + '\\')) return { ok: false, error: '不是记忆文件' }
  try {
    const st = statSync(p)
    if (!st.isFile()) return { ok: false, error: '不是文件' }
    if (st.size > 256 * 1024) return { ok: false, error: '文件太大，请用其他应用打开' }
    return { ok: true, text: readFileSync(p, 'utf8') }
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}
/** 清空记忆：删掉里面所有的文件（文件夹本身保留） */
export function clearMemory(dir: string): number {
  if (!dir || !isDir(dir)) return 0
  let n = 0
  for (const f of readdirSync(dir)) {
    try {
      rmSync(join(dir, f), { recursive: true, force: true })
      n++
    } catch {
      /* ignore */
    }
  }
  return n
}
/** 复制一份记忆（目标里已有的同名文件不覆盖）；返回复制的文件数 */
export function copyMemory(from: string, to: string): number {
  if (!isDir(from)) return 0
  const files = listMemory(from)
  if (!files.length) return 0
  mkdirSync(to, { recursive: true })
  let n = 0
  for (const f of files) {
    const dst = join(to, f.name)
    if (existsSync(dst)) continue
    try {
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(join(from, f.name), dst)
      n++
    } catch {
      /* ignore */
    }
  }
  return n
}
export const nameOfDir = (p: string) => basename(p) || p
