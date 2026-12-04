// Renderer-only fixture. No application main/preload, filesystem scan, tool, or account is loaded.
const root = '/fixture/导入目录 空格 & [测试]'
const row = (id, path, suggested, extra = {}) => ({ id, path, name: path.split('/').at(-1), suggested, allowed: [suggested], existing: [], reason: '确定性 UI 测试候选', parentProjectPath: null, ...extra })
const preview = {
  token: 'fixture-token', root, truncated: true, skipped: 3,
  rows: [
    row('project', root, 'project'),
    row('task', `${root}/task-001`, 'task', { parentProjectPath: root }),
    row('folder', `${root}/普通文件夹`, 'folder', { allowed: ['project', 'task'], parentProjectPath: root }),
    row('existing', `${root}/已登记任务`, 'task', { existing: ['task'] }),
    row('missing', `${root}/缺少父项目任务`, 'task', { parentProjectPath: '/fixture/未列出的父项目' })
  ]
}
const qa = window.__directoryImportQa = {
  root, preview, nextPreview: preview, pickerCalls: 0, confirms: [], cancels: [], starts: [], events: [],
  pickerError: '', confirmError: '', cancelError: '', listError: '', delay: 150,
  data: { projects: [], tasks: [], version: '0.4.1-preview.5-ui-fixture' }
}
const delay = () => new Promise(resolve => setTimeout(resolve, qa.delay))
const unexpected = name => async (...args) => { qa.starts.push({ name, args }); throw new Error(`Unexpected tool operation: ${name}`) }
window.desk = {
  async list() { if (qa.listError) throw new Error(qa.listError); return structuredClone(qa.data) },
  async pickDirectoryImport() {
    qa.pickerCalls++
    document.activeElement?.blur()
    await delay()
    if (qa.pickerError) throw new Error(qa.pickerError)
    return structuredClone(qa.nextPreview)
  },
  async confirmDirectoryImport(token, picks) {
    qa.confirms.push({ token, picks: structuredClone(picks) })
    await delay()
    if (qa.confirmError) throw new Error(qa.confirmError)
    const projectsBefore = qa.data.projects.length, tasksBefore = qa.data.tasks.length
    for (const pick of picks) {
      const candidate = qa.preview.rows.find(row => row.id === pick.id)
      if (pick.kind === 'project' && !qa.data.projects.some(project => project.path === candidate.path)) qa.data.projects.push({ id: candidate.id, path: candidate.path, name: candidate.name })
      if (pick.kind === 'task') {
        if (!qa.data.projects.some(project => project.path === candidate.parentProjectPath)) qa.data.projects.push({ id: 'parent', path: candidate.parentProjectPath, name: candidate.parentProjectPath.split('/').at(-1) })
        qa.data.tasks.push({ id: candidate.id, projectId: qa.data.projects.find(project => project.path === candidate.parentProjectPath).id, cwd: candidate.path, title: candidate.name })
      }
    }
    return { projectsAdded: qa.data.projects.length - projectsBefore, tasksAdded: qa.data.tasks.length - tasksBefore, skipped: 0 }
  },
  async cancelDirectoryImport(token) { qa.cancels.push(token); await delay(); if (qa.cancelError) throw new Error(qa.cancelError) },
  onOutput() { return () => {} }, onExit() { return () => {} },
  addProject: unexpected('addProject'), newTask: unexpected('newTask'), open: unexpected('open'), input: unexpected('input'), restart: unexpected('restart'), reveal: unexpected('reveal'),
  chat: {
    async detect() { return { available: false, message: '未安装 Claude，目录导入仍可使用' } },
    async attention() { return [] },
    async settings() { return { executable: '', args: [] } },
    async search() { return [] },
    async state() { return { running: false, entries: [], adapter: { phase: 'idle', pending: [] } } },
    async select() { return this.state() },
    submit: unexpected('chat.submit'), start: unexpected('chat.start'), quickTask: unexpected('chat.quickTask')
  }
}
document.addEventListener('DOMContentLoaded', () => {
  for (const kind of ['click', 'input']) document.addEventListener(kind, event => qa.events.push({ kind, trusted: event.isTrusted, target: event.target?.getAttribute?.('data-testid') }), true)
})
