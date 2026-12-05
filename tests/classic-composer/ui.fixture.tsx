import React from 'react'
import { createRoot } from 'react-dom/client'
import '../../src/renderer/src/styles/app.css'

const f = window as any
const { DEFAULT_SETTINGS } = await import('../../src/shared/types')
const makeTask = (id: string, cwd = '/fixture/project') => ({ id, cwd, group: cwd, home: cwd, title: id, pinned: false, archived: false, createdAt: Date.now(), updatedAt: Date.now(), permissionMode: 'default', model: '', source: 'desk', unread: false, state: 'idle', pendingCount: 0, memory: 'task', dirMode: 'folder' })
f.__calls = []
f.__errors = []
window.addEventListener('error', e => f.__errors.push(String(e.error || e.message)))
window.addEventListener('unhandledrejection', e => f.__errors.push(String(e.reason)))
f.__controls = { create: 'ok', send: 'ok', trusted: true, gates: {} }
f.__tasks = [makeTask('A'), makeTask('B')]
f.__waiters = {}
f.__release = (name: string) => { f.__controls.gates[name] = false; const list = f.__waiters[name] || []; delete f.__waiters[name]; list.forEach((resolve: () => void) => resolve()) }
const gate = (name: string) => f.__controls.gates[name] ? new Promise<void>(resolve => (f.__waiters[name] ||= []).push(resolve)) : Promise.resolve()
const record = (name: string, ...args: unknown[]) => f.__calls.push([name, ...args])
f.api = {
  app: { quickWorkspace: async () => { record('quickWorkspace'); await gate('workspace'); return '/fixture/quick-workspace' } },
  tasks: {
    list: async () => [...f.__tasks],
    create: async (p: any) => { record('create', p); await gate('create'); if (f.__controls.create === 'throw') throw new Error('injected create rejection'); if (f.__controls.create === 'fail') return { ok: false, error: 'injected create failure' }; const task = { ...makeTask(p.id, p.cwd), permissionMode: p.permissionMode, fullAccessConfirmed: p.permissionMode === 'bypassPermissions' && p.fullAccessConfirmed === true ? true : undefined, model: p.model }; f.__tasks.unshift(task); return { ok: true, task } },
    send: async (...args: unknown[]) => { record('send', ...args); await gate('send'); if (f.__controls.send === 'throw') throw new Error('injected send rejection'); return f.__controls.send === 'fail' ? { ok: false, error: 'injected send failure' } : { ok: true } },
    runDir: async (id: string) => { record('runDir', id); await gate('runDir'); if (f.__controls.runDirThrow) throw new Error('runDir unavailable'); return f.__tasks.find((t: any) => t.id === id)?.cwd ?? null },
    history: async (id: string) => id === 'history' ? [{ type: 'deskcode_error', error: 'historical engine failure', timestamp: '2026-12-01T00:00:00Z' }] : [],
    copyResume: async (id: string) => { record('copyResume', id); if (f.__controls.copyFail) throw new Error('no local session'); return { cwd: '/fixture/resume-directory' } },
    setMode: async (id: string, mode: string, fullAccessConfirmed?: boolean) => { record('setMode', id, mode, fullAccessConfirmed); await gate('setMode'); const task = f.__tasks.find((t: any) => t.id === id); if (f.__controls.modeFail || (mode === 'bypassPermissions' && (fullAccessConfirmed !== true || task?.state === 'running' || task?.state === 'waiting' || task?.pendingCount))) return { ok: false, error: 'fixture permission mode rejected' }; if (task) { task.permissionMode = mode; task.fullAccessConfirmed = mode === 'bypassPermissions' ? true : undefined }; return { ok: true } },
    setModel: async () => {}, interrupt: async () => {}
  },
  projects: {
    isTrusted: async (cwd: string) => { record('isTrusted', cwd); await gate('isTrusted'); return f.__controls.trusted },
    trust: async (cwd: string) => { record('trust', cwd); await gate('trust'); f.__controls.trusted = true; return true },
    recent: async () => [], state: async () => ({ mine: [], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {}, defaultParent: '', gitAvailable: false }),
    dirOptions: async () => ({ worktree: { ok: false, why: 'fixture' } })
  },
  fs: {
    pickAttachments: async () => [
      { path: '/fixture/image.png', name: 'image.png', image: { mediaType: 'image/png', data: 'aGVsbG8=' } },
      { path: '/fixture/spec.txt', name: 'spec.txt', size: 42 }
    ],
    pathOf: () => '', search: async () => []
  },
  files: { outputs: async () => [], stat: async () => [] },
  git: { info: async () => null },
  models: { list: async () => ({ models: [], source: 'cli', updatedAt: Date.now() }) },
  ui: { setActiveTask: async () => {} },
  services: { list: async () => ({ services: [], bg: [] }) },
  on: () => () => {}
}
const { useStore } = await import('../../src/renderer/src/store')
const { NewTask } = await import('../../src/renderer/src/components/NewTask')
const { TaskView } = await import('../../src/renderer/src/components/TaskView')
const { TrustDialog } = await import('../../src/renderer/src/components/Dialogs')
const { FullAccessDialog } = await import('../../src/renderer/src/components/FullAccessDialog')
const { TimelineBuilder } = await import('../../src/shared/timeline')
f.__store = useStore
f.__TimelineBuilder = TimelineBuilder
f.__new = (cwd = '/fixture/project') => useStore.getState().openNew(cwd)
f.__task = (id: string) => useStore.setState({ view: 'task', activeId: id, trustPrompt: null, tasks: [...f.__tasks] })
useStore.setState({ ready: true, app: { version: 'fixture', platform: 'linux', arch: 'x64', userData: '/fixture/userData', home: '/fixture/home' }, settings: DEFAULT_SETTINGS, tasks: [...f.__tasks], draft: { id: crypto.randomUUID(), cwd: '/fixture/project', mode: 'default', model: '' } })
function Fixture() {
  const view = useStore(s => s.view)
  const toast = useStore(s => s.toastMsg)
  return <><main>{view === 'new' ? <NewTask /> : <TaskView />}</main><TrustDialog /><FullAccessDialog /><output id="fixture-toast">{toast}</output></>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
f.__ready = true
