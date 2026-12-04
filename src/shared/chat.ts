/** 固定的本机进程桥接：页面不能指定命令、授权参数或任意 IPC 通道。 */
export interface ChatEntry { id: string; kind: 'user' | 'output' | 'notice'; text: string; at: number }
export interface ClaudePermission { id: string; tool: string; detail: string }
export type ClaudePhase = 'idle' | 'starting' | 'working' | 'ready' | 'permission' | 'login' | 'logging-in' | 'error'
/** 最近一次实际提交的结果留在本次运行内，避免轮询错过快速成功或失败。 */
export interface ClaudeTurn { id: string; status: 'working' | 'succeeded' | 'failed' }
export interface ClaudeState { phase: ClaudePhase; pending: ClaudePermission[]; message?: string; turn?: ClaudeTurn }
export interface ChatAttention { id: string; count: number; kind: 'permission' | 'login' }
export interface ChatDetection { available: boolean; message: string }
export interface ChatState { running: boolean; entries: ChatEntry[]; adapter?: ClaudeState }
export interface ChatSettings { executable: string; args: string[] }
export interface ChatApi {
  detect(): Promise<ChatDetection>
  quickTask(title: string): Promise<{id: string}>
  submit(id: string, text: string): Promise<void>
  decide(id: string, requestId: string, allow: boolean): Promise<void>
  login(id: string): Promise<void>
  cancelLogin(id: string): Promise<void>
  attention(): Promise<ChatAttention[]>
  settings(): Promise<ChatSettings>
  configure(executable: string, args: string[]): Promise<void>
  select(id: string): Promise<ChatState>
  state(id: string): Promise<ChatState>
  /** 仅用于显式采用旧版通用程序的附加入口。 */
  start(id: string): Promise<ChatState>
  send(id: string, text: string): Promise<void>
  search(q: string): Promise<Array<{ id: string; text: string }>>
}
export const CHAT_CHANNELS = {
  detect: 'desk:chat:detect', quickTask: 'desk:chat:quick-task', submit: 'desk:chat:submit', decide: 'desk:chat:decide',
  login: 'desk:chat:login', cancelLogin:'desk:chat:cancel-login', attention: 'desk:chat:attention',
  settings: 'desk:chat:settings', configure: 'desk:chat:configure', select: 'desk:chat:select', state: 'desk:chat:state',
  start: 'desk:chat:start', send: 'desk:chat:send', search: 'desk:chat:search'
} as const
