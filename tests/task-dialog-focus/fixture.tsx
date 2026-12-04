import React from 'react'
import { createRoot } from 'react-dom/client'
import App from '@focus-app'
import '@focus-style'

// Real product renderer, fake capability boundary: no main/preload, files, account or provider.
const copy = <T,>(value: T): T => structuredClone(value)
const projects = [
  { id: 'alpha', name: '验收项目 Alpha', path: '/fixture-not-a-real-directory/alpha' },
  { id: 'beta', name: '验收项目 Beta', path: '/fixture-not-a-real-directory/beta' }
]
const tasks = [{ id: 'running-task', projectId: 'alpha', title: '内存中的活动任务', cwd: '/fixture-not-a-real-directory/alpha/task' }]
const calls: Array<Record<string, unknown>> = []
let attentionReads = 0
let stateReads = 0
let pendingCreate: (() => void) | null = null
let running = true
const log = (method: string, payload: Record<string, unknown> = {}) => calls.push({ method, at: performance.now(), ...payload })
const forbidden = async () => { log('FORBIDDEN'); throw new Error('File, account, provider and terminal operations forbidden in focus fixture') }
const state = () => ({ running, entries: [], adapter: { phase: running ? 'working' : 'idle', pending: [] } })
window.desk = {
  list: async () => { log('list'); return copy({ projects, tasks, version: 'focus-fixture' }) },
  newTask: async (projectId: string, title: string, isolated: boolean) => {
    log('newTask', { projectId, title, isolated })
    const id = `created-${calls.filter(call => call.method === 'newTask').length}`
    await new Promise<void>(resolve => { pendingCreate = resolve })
    pendingCreate = null
    tasks.push({ id, projectId, title, cwd: '/fixture-not-a-real-directory/created' })
    return { id }
  },
  addProject: forbidden, open: forbidden, restart: forbidden, input: forbidden,
  resize: forbidden, reveal: forbidden, openFile: forbidden,
  renameTask: forbidden, removeProject: forbidden,
  removeTask: async (id: string) => { log('removeTask', { id }) },
  stop: async (id: string) => { log('stop', { id }); running = false },
  onOutput: () => () => {}, onExit: () => () => {},
  chat: {
    detect: async () => ({ available: true, message: 'local fixture' }),
    attention: async () => { attentionReads++; return [] },
    settings: async () => ({ executable: '', args: [] }),
    configure: forbidden, quickTask: forbidden, submit: forbidden, start: forbidden,
    decide: forbidden, login: forbidden, cancelLogin: forbidden,
    search: async () => [],
    select: async () => { stateReads++; return copy(state()) },
    state: async () => { stateReads++; return copy(state()) }
  }
} as typeof window.desk
Object.assign(window, { focusFixture: {
  calls,
  stats: () => ({ attentionReads, stateReads, pendingCreate: !!pendingCreate }),
  releaseCreate: () => { if (!pendingCreate) throw new Error('No pending create'); pendingCreate() }
} })
createRoot(document.getElementById('root')!).render(<App />)
