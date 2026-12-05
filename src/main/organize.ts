// 一键整理：以前的任务都直接在项目文件夹里工作，一个项目里有多个任务时文件会混在一起。
// 整理 = 给每个任务建一个专属文件夹，之后它新建、修改的文件都放进去；以前做的文件不移动、不删除，还在原处，Claude 会被告知。
// 同时把记忆改成「每个任务单独一份」，可以把项目原有的记忆复制给每个任务一份。整理可以撤销。
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import * as store from './store'
import * as engine from './engine'
import { oplog } from './oplog'
import { copyMemory, excludeInGit, listMemory, projectMemoryDir, removeIfEmpty, taskMemoryDir, uniqueFolderName } from './taskdir'
import type { OrganizeBatch, OrganizeProject, OrganizeResult, OrganizeState, TaskListItem } from '@shared/types'

const isDir = (p: string | undefined) => {
  try {
    return !!p && existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}
const nameOf = (p: string) => store.projectNames()[p] || p.split(/[\\/]/).filter(Boolean).pop() || p


/**
 * 找出需要整理的项目：同一个文件夹里有 2 个以上「直接在这个文件夹里工作」的任务。
 * 只整理在 DeskCode 里新建的、没有归档的任务；终端里开始的历史会话不动。
 */
export async function buildState(): Promise<OrganizeState> {
  const all = await engine.listTasks()
  const hidden = new Set(store.hiddenProjects())
  const byDir = new Map<string, TaskListItem[]>()
  // 项目里已经整理过的任务数：上次因为正在运行跳过的任务，等它空下来还要能再整理
  const organized = new Map<string, number>()
  for (const t of all) {
    if (!t.archived && t.source === 'desk' && t.dirMode && t.workDirFrom) organized.set(t.workDirFrom, (organized.get(t.workDirFrom) ?? 0) + 1)
  }
  for (const t of all) {
    if (t.archived || t.source !== 'desk' || t.dirMode || t.dirShared) continue
    if (!t.cwd || !isDir(t.cwd) || hidden.has(t.cwd) || engine.isBroadDir(t.cwd) || !engine.isTrusted(t.cwd)) continue
    // 工作文件夹在某个项目的子文件夹里：已经和别的任务分开了
    if (engine.homeOf(t.cwd) !== t.cwd) continue
    const list = byDir.get(t.cwd) ?? []
    list.push(t)
    byDir.set(t.cwd, list)
  }
  const projects: OrganizeProject[] = []
  for (const [path, tasks] of byDir) {
    if (tasks.length < 2 && !(organized.get(path) && tasks.length)) continue
    projects.push({
      path,
      name: nameOf(path),
      memoryFiles: listMemory(projectMemoryDir(path)).length,
      tasks: tasks
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((t) => ({ id: t.id, title: t.title, from: path, to: join(path, uniqueFolderName(path, t.title, t.id, true)), busy: engine.isTaskBusy(t.id) || undefined }))
    })
  }
  projects.sort((a, b) => b.tasks.length - a.tasks.length)
  const sig = createHash('sha1').update(projects.map((p) => p.path + ':' + p.tasks.map((t) => t.id).sort().join(',')).sort().join('|')).digest('hex').slice(0, 16)
  return { projects, sig, dismissed: !!projects.length && store.organizeDismissed() === sig, last: store.organizeBatches().find((b) => !b.undone) }
}

/** 整理：opts.projects 不传 = 全部；copyMemory = 把项目原有的记忆复制给每个任务一份 */
export async function applyOrganize(opts: { projects?: string[]; copyMemory?: boolean }): Promise<OrganizeResult> {
  const state = await buildState()
  const chosen = state.projects.filter((p) => !opts.projects || opts.projects.includes(p.path))
  if (!chosen.length) return { ok: false, error: '没有需要整理的任务' }
  const batch: OrganizeBatch = { id: randomUUID(), ts: Date.now(), copyMemory: !!opts.copyMemory, tasks: [] }
  let skipped = 0
  for (const proj of chosen) {
    for (const t of proj.tasks) {
      // 正在运行 / 等你确认的任务这次不动，等它空下来再整理
      if (t.busy || engine.isTaskBusy(t.id) || !(await engine.releaseRuntime(t.id))) {
        skipped++
        continue
      }
      try {
        mkdirSync(t.to, { recursive: true })
        excludeInGit(proj.path, t.to.slice(proj.path.length + 1))
        store.trustPath(t.to)
        if (opts.copyMemory) copyMemory(projectMemoryDir(proj.path), taskMemoryDir(t.id))
        store.upsertTaskMeta(t.id, { cwd: t.to, workDirFrom: t.from, workDirNoted: false, dirMode: 'folder', dirOf: proj.path, memory: 'task' })
        batch.tasks.push({ id: t.id, title: t.title, from: t.from, to: t.to, project: proj.path })
      } catch (e: any) {
        skipped++
        oplog('system', 'task.organize.fail', { taskId: t.id, cwd: proj.path, detail: `「${t.title}」整理失败：${String(e?.message ?? e)}` })
      }
    }
  }
  if (!batch.tasks.length) return { ok: false, error: skipped ? '这些任务正在运行，等它们空下来再整理' : '没有需要整理的任务', skipped }
  store.addOrganizeBatch(batch)
  const names = [...new Set(batch.tasks.map((t) => nameOf(t.project)))]
  oplog('user', 'task.organize', {
    detail: `一键整理：${batch.tasks.length} 个任务各自有了专属文件夹（${names.join('、').slice(0, 120)}）｜记忆改为按任务${opts.copyMemory ? '，已把项目原有的记忆复制给每个任务' : ''}${skipped ? `｜${skipped} 个任务正在运行，没有整理` : ''}`
  })
  for (const t of batch.tasks) oplog('system', 'task.organize.item', { taskId: t.id, cwd: t.to, detail: `「${t.title}」：${t.from} → ${t.to}` })
  engine.tasksChanged()
  return { ok: true, batch, skipped }
}

/** 撤销一次整理：任务回到原来的项目文件夹、记忆回到原来的方式；专属文件夹里已经有文件的保留不动 */
export async function undoOrganize(batchId: string): Promise<OrganizeResult> {
  const b = store.organizeBatches().find((x) => x.id === batchId)
  if (!b) return { ok: false, error: '找不到这次整理的记录' }
  if (b.undone) return { ok: false, error: '这次整理已经撤销过了' }
  let skipped = 0
  let done = 0
  for (const t of b.tasks) {
    const meta = store.getTaskMeta(t.id)
    // 之后又改过工作文件夹（再次整理、移动）的不动
    if (!meta || meta.cwd !== t.to || !(await engine.releaseRuntime(t.id))) {
      skipped++
      continue
    }
    const told = !!meta.workDirNoted // 已经告诉过 Claude 换了文件夹：撤销后再说一次
    store.upsertTaskMeta(t.id, {
      cwd: t.from,
      dirMode: undefined,
      dirOf: undefined,
      dirBranch: undefined,
      memory: undefined,
      workDirFrom: told ? t.to : undefined,
      workDirNoted: told ? false : undefined
    })
    removeIfEmpty(t.to)
    done++
  }
  if (!done) return { ok: false, error: skipped ? '这些任务正在运行，或者之后又改过文件夹，没能撤销' : '没有可撤销的任务', skipped }
  store.markOrganizeUndone(b.id)
  oplog('user', 'task.organize.undo', { detail: `撤销一键整理：${done} 个任务回到原来的项目文件夹，记忆回到原来的方式${skipped ? `｜${skipped} 个没能撤销` : ''}` })
  engine.tasksChanged()
  return { ok: true, batch: b, skipped }
}
