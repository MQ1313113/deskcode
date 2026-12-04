import type { DirectoryImportPick, DirectoryImportPreview, DirectoryImportResult } from './directoryImport'

/** The renderer has no arbitrary command, path-to-spawn, settings, or generic IPC API. */
export interface WorkbenchProject {
  id: string
  name: string
  path: string
}

export interface WorkbenchTask {
  id: string
  projectId: string
  title: string
  cwd: string
}

export interface WorkbenchList {
  projects: WorkbenchProject[]
  tasks: WorkbenchTask[]
  version: string
}

export interface TerminalSnapshot {
  /** Bounded in-memory scrollback only. Never persisted to disk. */
  buffer: string
  running: boolean
  /** Snapshot includes all output up to and including this sequence number. */
  seq: number
}

export interface TerminalOutput {
  id: string
  data: string
  /** Strictly increasing per task, including across explicit restarts in this app process. */
  seq: number
}

export interface TerminalExit {
  id: string
  code: number
}

export interface WorkbenchApi {
  list(): Promise<WorkbenchList>
  addProject(): Promise<void>
  pickDirectoryImport(): Promise<DirectoryImportPreview | null>
  confirmDirectoryImport(token: string, picks: DirectoryImportPick[]): Promise<DirectoryImportResult>
  cancelDirectoryImport(token: string): Promise<void>
  newTask(projectId: string, title: string, isolated: boolean): Promise<{ id: string }>
  open(id: string, cols: number, rows: number): Promise<TerminalSnapshot>
  input(id: string, data: string): Promise<void>
  resize(id: string, cols: number, rows: number): Promise<void>
  stop(id: string): Promise<void>
  restart(id: string, cols: number, rows: number): Promise<TerminalSnapshot>
  onOutput(cb: (event: TerminalOutput) => void): () => void
  onExit(cb: (event: TerminalExit) => void): () => void
  reveal(id: string): Promise<void>
  openFile(id: string): Promise<void>
  renameTask(id: string, title: string): Promise<void>
  removeTask(id: string): Promise<void>
  removeProject(id: string): Promise<void>
}

export const WORKBENCH_CHANNELS = {
  list: 'desk:list',
  addProject: 'desk:addProject',
  pickDirectoryImport: 'desk:pickDirectoryImport',
  confirmDirectoryImport: 'desk:confirmDirectoryImport',
  cancelDirectoryImport: 'desk:cancelDirectoryImport',
  newTask: 'desk:newTask',
  open: 'desk:open',
  input: 'desk:input',
  resize: 'desk:resize',
  stop: 'desk:stop',
  restart: 'desk:restart',
  reveal: 'desk:reveal',
  openFile: 'desk:openFile',
  renameTask: 'desk:renameTask',
  removeTask: 'desk:removeTask',
  removeProject: 'desk:removeProject',
  output: 'desk:output',
  exit: 'desk:exit'
} as const
