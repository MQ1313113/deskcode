// v0.4 通用工作台附加功能；不包含模型、密钥或历史会话类型。
export interface ExtraDirectories { projectPath: string | null; cwd: string | null }
export interface ExtraServiceInput { name: string; command: string; cwd: string; projectPath?: string | null }
export type ExtraServiceStatus = 'idle' | 'starting' | 'running' | 'stopping' | 'exited' | 'failed'
export interface ExtraService {
  id: string; name: string; command: string; cwd: string; projectPath: string | null
  status: ExtraServiceStatus; pid?: number; startedAt?: number; endedAt?: number; exitCode?: number | null; error?: string
}
export interface ExtraDirectory { token: string; path: string }
export interface SheetData { name: string; rows: string[][]; totalRows: number; totalCols: number; truncated: boolean }
export type ExtraPreviewData =
  | { type: 'text'; text: string; truncated: boolean; encoding: string; size: number }
  | { type: 'sheet'; sheets: SheetData[] }
  | { type: 'word'; html: string; warnings: number }
  | { type: 'slides'; thumb?: string; slides: { n: number; texts: string[] }[] }
  | { type: 'thumb'; thumb?: string }
  | { type: 'image'; dataUrl: string }
  | { type: 'pdf'; thumb?: string }
  | { type: 'error'; error: string }
export interface ExtraFile { token: string; name: string; size: number; kind: string; preview: ExtraPreviewData }
/** Canonical slash-separated task-relative path; never an arbitrary absolute local path. */
export interface ExtraArtifact { path: string; name: string; change: 'added' | 'modified' }
export interface UpdateInfo { version: string; name: string; notes: string; publishedAt: string; pageUrl: string; assetName?: string; assetSize?: number }
export interface UpdateProgress { received: number; total: number; speed?: number; via?: string; conns?: number; note?: string }
export interface UpdateInstallResult { ok: boolean; canceled?: boolean; error?: string }
export type UpdateStatus = 'idle' | 'checking' | 'uptodate' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
export interface UpdateState {
  status: UpdateStatus; installPending?: boolean; current: string; repo: string; info?: UpdateInfo; progress?: UpdateProgress
  error?: string; retryAt?: number; lastCheck?: number; canAutoInstall: boolean; manualReason?: string
}
export interface ExtraResult { ok: boolean; canceled?: boolean; error?: string }
export interface ExtrasApi {
  directories(): Promise<ExtraDirectories>
  chooseServiceDirectory(): Promise<ExtraDirectory | null>
  services(): Promise<ExtraService[]>
  addService(input: ExtraServiceInput, directoryToken?: string): Promise<ExtraService>
  startService(id: string): Promise<ExtraResult>
  stopService(id: string): Promise<ExtraResult>
  removeService(id: string): Promise<ExtraResult>
  serviceLogs(id: string): Promise<string>
  saveServiceLog(id: string): Promise<ExtraResult>
  artifacts(id: string): Promise<ExtraArtifact[]>
  previewArtifact(id: string, path: string): Promise<ExtraFile>
  pickFile(): Promise<ExtraFile | null>
  refreshFile(token: string): Promise<ExtraFile>
  saveFileAs(token: string): Promise<ExtraResult>
  releaseFile(token: string): Promise<void>
  openPdf(token: string): Promise<ExtraResult>
  updateState(): Promise<UpdateState>
  checkUpdate(): Promise<UpdateState>
  downloadUpdate(): Promise<UpdateState>
  cancelUpdate(): Promise<void>
  installUpdate(): Promise<UpdateInstallResult>
  openReleasePage(): Promise<void>
  onUpdate(callback: (state: UpdateState) => void): () => void
}
