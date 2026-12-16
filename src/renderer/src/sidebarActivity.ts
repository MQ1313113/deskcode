import { projectKey, type ServiceView } from '@shared/services'
import type { TaskListItem } from '@shared/types'

type RunningService = { name: string; project: string; owner?: string }

/** 只在运行归属或展示内容变化时刷新侧栏。CPU、内存和端口推送不影响列表。 */
export function createRunningSelector() {
  let previous: ServiceView[] | undefined
  let snapshot: RunningService[] = []
  return ({ services }: { services: ServiceView[] }) => {
    if (services === previous) return snapshot
    previous = services
    const next: RunningService[] = []
    for (const s of services) {
      if (s.run.status === 'running') next.push({ name: s.name, project: s.project, owner: s.run.taskId ?? s.taskId })
    }
    if (next.length !== snapshot.length || next.some((v, i) => {
      const old = snapshot[i]
      return v.owner !== old.owner || v.project !== old.project || v.name !== old.name
    })) snapshot = next
    return snapshot
  }
}

export function sidebarActivity(tasks: TaskListItem[], running: RunningService[]) {
  const byTask = new Map<string, string[]>()
  const byProject = new Map<string, string[]>()
  const executing = new Map<string, number>()
  const add = (map: Map<string, string[]>, key: string, name: string) => {
    const names = map.get(key)
    if (names) names.push(name)
    else map.set(key, [name])
  }
  const owners = new Map<string, TaskListItem>()
  const directories = new Map<string, TaskListItem | null>()
  for (const t of tasks) {
    const group = t.group || t.cwd
    if (t.state === 'running') executing.set(group, (executing.get(group) ?? 0) + 1)
    if (!running.length) continue
    owners.set(t.id, t)
    for (const dir of [t.cwd, t.workDirFrom]) {
      if (!dir) continue
      const key = projectKey(dir)
      if (!directories.has(key)) directories.set(key, t)
      else if (directories.get(key) !== t) directories.set(key, null)
    }
  }
  for (const s of running) {
    const key = projectKey(s.project)
    // 旧版没有启动记录时才按目录推断；共享目录不能让所有任务同时亮灯。
    const t = s.owner ? owners.get(s.owner) : directories.get(key)
    if (t) add(byTask, t.id, s.name)
    const project = t ? projectKey(t.group || t.cwd) : key
    add(byProject, project, t ? `${s.name}（${t.title}${t.pinned ? ' · 置顶' : t.archived ? ' · 已归档' : ''}）` : s.name)
  }
  return { byTask, byProject, executing }
}

export function serviceHint(names?: string[]) {
  if (!names?.length) return undefined
  const list = names.slice(0, 4).map((s) => s.length > 64 ? `${s.slice(0, 63)}…` : s)
  return `${names.length} 个服务运行中\n${list.join('\n')}${names.length > list.length ? '\n…' : ''}`
}
