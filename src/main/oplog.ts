import { app } from 'electron'
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 新环境专用目录：绝不加载旧 data/settings 或服务配置。 */
export function extrasDataDir(): string {
  const dir = join(app.getPath('userData'), 'workbench-extras-v1')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}
/** 元数据审计，不收集命令内容、日志、敏感输入或预览文件内容；不接入模型。 */
export function oplog(actor: 'user' | 'system', action: string, extra: { detail?: string; cwd?: string } = {}) {
  try {
    const file = join(extrasDataDir(), 'operations.jsonl')
    if (existsSync(file) && statSync(file).size > 2 * 1024 * 1024) renameSync(file, file + '.previous')
    appendFileSync(file, JSON.stringify({ ts: Date.now(), actor, action, detail: extra.detail?.slice(0, 300) }) + '\n', { encoding: 'utf8', mode: 0o600 })
  } catch (error) { console.warn('[extras] 审计写入失败', error) }
}
