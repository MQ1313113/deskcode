import type { OutputFile } from './types'
import { normalize, resolveIn } from './files'

/** 声明交付只核对路径和实际文件，不按扩展名猜成品，也不扫描目录。 */
export function validateDeliveryPaths(paths: string[], cwd: string, home: string, isFile: (path: string) => boolean, isInternal: (path: string) => boolean): string[] {
  if (!Array.isArray(paths) || paths.length > 100) throw new Error('交付清单最多包含 100 个文件。')
  const seen = new Set<string>(), result: string[] = []
  for (const path of paths) {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw new Error('交付清单包含无效路径。')
    const resolved = normalize(resolveIn(cwd, path, home))
    const key = /^[A-Za-z]:/.test(resolved) ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    if (isInternal(resolved)) throw new Error(`内部记忆文件不能作为交付文件：${resolved}`)
    if (!isFile(resolved)) throw new Error(`交付文件不存在或不是普通文件：${resolved}`)
    seen.add(key)
    result.push(resolved)
  }
  return result
}

/** 同一输入最后一次清单整体替换；预览、扫描和其他轮的记录保留。空路径是无交付标记。 */
export function replaceDeliveryRecords(list: OutputFile[], paths: string[], turnId: string, toolUseId: string | undefined, ts: number): OutputFile[] {
  const kept = list.filter(f => f.src !== 'deliver' || f.turnId !== turnId)
  const records = (paths.length ? paths : ['']).map(path => ({ path, ts, src: 'deliver' as const, turnId, toolUseId }))
  return [...kept, ...records].sort((a, b) => a.ts - b.ts).slice(-300)
}
