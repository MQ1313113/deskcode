import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

/** 仅在用户点击发送且未指定项目时调用。没有可由界面提供的路径参数。 */
export function ensureClassicWorkspace(home: string): { path: string; created: boolean } {
  const path = join(realpathSync(home), 'DeskCode 经典工作区')
  let created = false
  try { mkdirSync(path, { mode: 0o700 }); created = true }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('无法建立默认工作区，请选择一个可写的项目目录。') }
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) throw new Error('同名默认工作区不是普通目录。请手动选择正确的项目文件夹。')
  return { path, created }
}
