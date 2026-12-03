/** Supplier-neutral local PTY chat. No model transport or generic IPC is exposed. */
export interface ChatEntry {
  id: string
  kind: 'user' | 'output' | 'notice'
  text: string
  at: number
}

export interface ChatState {
  running: boolean
  entries: ChatEntry[]
}

export interface ChatSettings { executable: string; args: string[] }

export interface ChatApi {
  settings(): Promise<ChatSettings>
  configure(executable: string, args: string[]): Promise<void>
  /** Select a task for Extras/preview without starting a process. */
  select(id: string): Promise<ChatState>
  state(id: string): Promise<ChatState>
  /** Explicitly start the configured tool; never start a fallback shell. */
  start(id: string): Promise<ChatState>
  /** Send literal text to a live, directly spawned tool; never auto-start/replay. */
  send(id: string, text: string): Promise<void>
  search(q: string): Promise<Array<{ id: string; text: string }>>
}

export const CHAT_CHANNELS = {
  settings: 'desk:chat:settings', configure: 'desk:chat:configure',
  select: 'desk:chat:select', state: 'desk:chat:state', start: 'desk:chat:start',
  send: 'desk:chat:send', search: 'desk:chat:search'
} as const
