import React from 'react'
import { createRoot } from 'react-dom/client'
import App from '../../src/renderer/src/App'
import type { ChatState, DeskBridge } from '../../src/renderer/src/desk'
import '../../src/renderer/src/styles/app.css'

// Renderer-only fixture: never imports the main process, reads credentials or calls a provider.
const copy = <T,>(value: T): T => structuredClone(value)
const idle = (): ChatState => ({ running: false, entries: [], adapter: { phase: 'idle', pending: [] } })
const states: Record<string, ChatState> = { 'task-a': idle(), 'task-b': idle() }
const calls: Array<{ method: string; id?: string; text?: string }> = []
const queuedReads: Array<{ label: string; method: string; id: string; error?: string }> = []
const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void }>()
let nextSubmit: { label: string; reject?: string } | null = null
let entryNumber = 0
let available = true
let stopError = ''
let submitError = ''
const tasks = ['a', 'b'].map(letter => ({ id: `task-${letter}`, projectId: 'project', title: `Task ${letter.toUpperCase()}`, cwd: `/fixture/${letter}` }))
const log = (method: string, id?: string, text?: string) => { calls.push({ method, id, text }) }
async function read(method: string, id: string): Promise<ChatState> {
  log(method, id)
  const snapshot = copy(states[id])
  const index = queuedReads.findIndex(item => item.method === method && item.id === id)
  if (index >= 0) {
    const [hold] = queuedReads.splice(index, 1)
    await new Promise<void>((resolve, reject) => pending.set(hold.label, { resolve, reject }))
    if (hold.error) throw new Error(hold.error)
  }
  return snapshot
}
const bridge: DeskBridge = {
  list: async () => ({ projects: [{ id: 'project', name: 'Fixture project', path: '/fixture' }], tasks, version: 'renderer-fixture' }),
  addProject: async () => {}, newTask: async () => { throw new Error('unused') },
  renameTask: async () => {}, removeTask: async () => {}, removeProject: async () => {},
  open: async () => { throw new Error('automatic tasks must not open a terminal') },
  restart: async () => { throw new Error('automatic tasks must not restart a terminal') },
  input: async () => { throw new Error('automatic tasks must not write terminal input') }, resize: async () => {},
  stop: async id => {
    log('stop', id)
    if (stopError) throw new Error(stopError)
    states[id] = { ...states[id], running: false, adapter: { ...states[id].adapter!, phase: 'idle', pending: [] } }
  },
  onOutput: () => () => {}, onExit: () => () => {}, reveal: async () => {}, openFile: async () => {},
  chat: {
    detect: async () => { log('detect'); return { available, message: available ? 'fixture ready' : 'fixture unavailable' } },
    attention: async () => [], settings: async () => ({ executable: '', args: [] }), configure: async () => {},
    quickTask: async () => { throw new Error('unused') }, search: async () => [],
    select: id => read('select', id), state: id => read('state', id),
    start: async () => { throw new Error('automatic tasks must not call start') }, decide: async () => {},
    submit: async (id, text) => {
      log('submit', id, text)
      if (submitError) { const message = submitError; submitError = ''; throw new Error(message) }
      const turnId = `entry-${++entryNumber}`
      states[id] = { running: true, entries: [...states[id].entries, { id: turnId, kind: 'user', text, at: Date.now() }], adapter: { phase: 'working', pending: [], turn: { id: turnId, status: 'working' } } }
      if (nextSubmit) {
        const hold = nextSubmit; nextSubmit = null
        await new Promise<void>((resolve, reject) => pending.set(hold.label, { resolve, reject }))
        if (hold.reject) throw new Error(hold.reject)
      }
    },
    login: async id => { log('login', id); states[id] = { ...states[id], running: false, adapter: { ...states[id].adapter!, phase: 'idle', pending: [] } } },
    cancelLogin: async id => { log('cancelLogin', id); states[id] = { ...states[id], running: false, adapter: { ...states[id].adapter!, phase: 'idle', pending: [] } } }
  }
}
window.desk = bridge
Object.assign(window, { recoveryFixture: {
  calls, get: (id: string) => copy(states[id]),
  set: (id: string, value: ChatState) => { states[id] = copy(value) },
  finish: (id: string, phase = 'error', running = true, status = 'failed') => {
    const state = states[id]
    states[id] = { ...state, running, adapter: { phase: phase as 'error', pending: [], message: 'fixture provider/credential failure', turn: { id: state.adapter!.turn!.id, status: status as 'failed' } } }
  },
  holdRead: (label: string, method: string, id: string, error?: string) => { queuedReads.push({ label, method, id, error }) },
  holdSubmit: (label: string, reject?: string) => { nextSubmit = { label, reject } },
  pending: (label: string) => pending.has(label),
  release: (label: string) => { const hold = pending.get(label); if (!hold) throw new Error(`No pending ${label}`); pending.delete(label); hold.resolve() },
  setAvailable: (value: boolean) => { available = value },
  setStopError: (value: string) => { stopError = value },
  rejectSubmit: (value: string) => { submitError = value }
} })
createRoot(document.getElementById('root')!).render(<App />)
