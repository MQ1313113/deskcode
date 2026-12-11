import type { PermissionMode } from './types'

/** 仅允许客户端支持的 SDK 原生权限；IPC 输入不依赖 TypeScript 的静态类型。 */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'default' || value === 'acceptEdits' || value === 'plan' || value === 'bypassPermissions'
}

/** 旧 queryConfirm、未知或缺失的磁盘值回到 SDK default，绝不继承全局完全放行。 */
export function normalizePermissionMode(value: unknown): PermissionMode {
  return isPermissionMode(value) ? value : 'default'
}
