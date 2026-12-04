import type { TaskMeta } from './types'

/** Paths are display-only. Confirmation accepts only the capability and opaque row IDs. */
export type ClassicDirectoryImportKind = 'project' | 'task'
export interface ClassicDirectoryImportRow {
  id: string
  path: string
  name: string
  suggested: ClassicDirectoryImportKind | 'folder'
  allowed: ClassicDirectoryImportKind[]
  existing: ClassicDirectoryImportKind[]
  reason: string
  parentProjectPath: string | null
}
export interface ClassicDirectoryImportPreview {
  token: string
  root: string
  rows: ClassicDirectoryImportRow[]
  truncated: boolean
  skipped: number
}
export interface ClassicDirectoryImportPick { id: string; kind: ClassicDirectoryImportKind }
export interface ClassicDirectoryImportResult { projectsAdded: number; tasksAdded: number; skipped: number }
export interface ClassicDirectoryImportMarker { kind: 'directory'; version: 1 }
export type ClassicImportedTaskMeta = TaskMeta & { classicImport: ClassicDirectoryImportMarker }

/** Explicit app-created enrollment only; legacy source:'desk' alone is NOT authorization. */
export function isClassicImportedTask(meta: unknown): meta is ClassicImportedTaskMeta {
  if (!meta || typeof meta !== 'object') return false
  const value = meta as Partial<ClassicImportedTaskMeta>
  return value.source === 'desk' && value.classicImport?.kind === 'directory' && value.classicImport.version === 1
}
