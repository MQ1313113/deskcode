import type { DirectoryImportPick, DirectoryImportPreview, DirectoryImportResult } from '@shared/directoryImport'

export interface Project { id: string; name: string; path: string }
export interface Task { id: string; projectId: string; title: string; cwd: string }
export interface DeskList { projects: Project[]; tasks: Task[]; version: string }
export interface TerminalSnapshot { buffer: string; running: boolean; seq: number }
export interface TerminalOutput { id: string; data: string; seq: number }
export interface TerminalExit { id: string; code: number | null }
export interface ChatEntry { id: string; kind: 'user' | 'output' | 'notice'; text: string; at: number }
export type AdapterPhase = 'idle' | 'starting' | 'working' | 'ready' | 'permission' | 'login' | 'logging-in' | 'error'
export interface AdapterTurn { id: string; status: 'working' | 'succeeded' | 'failed' }
export interface AdapterState { phase: AdapterPhase; pending: Array<{ id: string; tool: string; detail: string }>; message?: string; turn?: AdapterTurn }
export interface ChatState { running: boolean; entries: ChatEntry[]; adapter?: AdapterState }
export interface ChatAttention { id: string; count: number; kind: 'permission' | 'login' }
export interface ChatDetection { available: boolean; message: string }
export interface ChatSettings { executable: string; args: string[] }
export interface ChatApi {
  detect(): Promise<ChatDetection>
  quickTask(title: string): Promise<{ id: string }>
  submit(id: string, text: string): Promise<void>
  decide(id: string, requestId: string, allow: boolean): Promise<void>
  login(id: string): Promise<void>
  cancelLogin(id: string): Promise<void>
  attention(): Promise<ChatAttention[]>
  settings(): Promise<ChatSettings>
  configure(executable: string, args: string[]): Promise<void>
  select(id: string): Promise<ChatState>
  state(id: string): Promise<ChatState>
  /** Only explicitly separate advanced/manual tool tasks may use start. */
  start(id: string): Promise<ChatState>
  search(q: string): Promise<Array<{ id: string; text: string }>>
}

/** Automatic tasks never attach a native terminal or fall back to a shell. */
export interface DeskBridge {
  chat: ChatApi
  list(): Promise<DeskList>
  addProject(): Promise<void>
  /** Optional for older preview bridges/fixtures; the UI reports unsupported versions. */
  pickDirectoryImport?(): Promise<DirectoryImportPreview | null>
  confirmDirectoryImport?(token: string, picks: DirectoryImportPick[]): Promise<DirectoryImportResult>
  cancelDirectoryImport?(token: string): Promise<void>
  newTask(projectId: string, title: string, isolated: boolean): Promise<{ id: string }>
  open(id: string, cols: number, rows: number): Promise<TerminalSnapshot>
  renameTask(id: string, title: string): Promise<void>
  removeTask(id: string): Promise<void>
  removeProject(id: string): Promise<void>
  input(id: string, data: string): Promise<void> | void
  resize(id: string, cols: number, rows: number): Promise<void> | void
  stop(id: string): Promise<void> | void
  restart(id: string, cols: number, rows: number): Promise<TerminalSnapshot | void>
  onOutput(cb: (event: TerminalOutput) => void): () => void
  onExit(cb: (event: TerminalExit) => void): () => void
  reveal(id: string): Promise<void> | void
  openFile(id: string): Promise<void> | void
}

declare global { interface Window { desk: DeskBridge } }

/** A failed latest accepted turn may be recovered, never inferred from absent output or process exit. */
export function recoverableMessage(state: ChatState | null): { id: string; text: string } | null {
  const turn = state?.adapter?.turn
  if (turn?.status !== 'failed') return null
  const entry = state?.entries.findLast(item => item.kind === 'user')
  return entry ? { id: turn.id, text: entry.text } : null
}

export function errorText(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
    .replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}
