/** The renderer confirms opaque snapshot/row IDs only; paths are display-only. */
export type DirectoryImportKind = 'project' | 'task'
export interface DirectoryImportRow {
  id: string
  path: string
  name: string
  suggested: DirectoryImportKind | 'folder'
  allowed: DirectoryImportKind[]
  existing: DirectoryImportKind[]
  reason: string
  parentProjectPath: string | null
}
export interface DirectoryImportPreview {
  token: string
  root: string
  rows: DirectoryImportRow[]
  truncated: boolean
  skipped: number
}
export interface DirectoryImportPick { id: string; kind: DirectoryImportKind }
export interface DirectoryImportResult { projectsAdded: number; tasksAdded: number; skipped: number }
