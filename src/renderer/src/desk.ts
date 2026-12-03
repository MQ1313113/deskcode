export interface Project { id: string; name: string; path: string }
export interface Task { id: string; projectId: string; title: string; cwd: string }
export interface DeskList { projects: Project[]; tasks: Task[]; version: string }
export interface TerminalSnapshot { buffer: string; running: boolean; seq: number }
export interface TerminalOutput { id: string; data: string; seq: number }
export interface TerminalExit { id: string; code: number | null }
export interface ChatEntry { id: string; kind: 'user' | 'output' | 'notice'; text: string; at: number }
export interface ChatState { running: boolean; entries: ChatEntry[] }
export interface ChatSettings { executable: string; args: string[] }
export interface ChatApi {
  settings(): Promise<ChatSettings>
  configure(executable: string, args: string[]): Promise<void>
  select(id: string): Promise<ChatState>
  state(id: string): Promise<ChatState>
  start(id: string): Promise<ChatState>
  send(id: string, text: string): Promise<void>
  search(q: string): Promise<Array<{ id: string; text: string }>>
}

/** Fixed preload capabilities. A native drawer attaches the chat program; it never falls back to a shell. */
export interface DeskBridge {
  chat: ChatApi
  list(): Promise<DeskList>
  addProject(): Promise<void>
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

export function errorText(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
    .replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}
