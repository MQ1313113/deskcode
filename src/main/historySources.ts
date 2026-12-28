import * as fs from 'node:fs/promises'
import { join } from 'node:path'

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
async function stamp(file: string, noLinks = false): Promise<any> {
  try {
    const stat = await fs.lstat(file, { bigint: true })
    if (noLinks && stat.isSymbolicLink()) throw new Error(`历史来源路径不能是软链接：${file}`)
    const fields = (s: typeof stat) => [String(s.dev), String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs), String(s.mode)]
    // SDK 可能跟随配置目录的软链接；同时检查链接和实际目标，不能只验证链接本身。
    if (stat.isSymbolicLink()) return [file, fields(stat), await fs.realpath(file), fields(await fs.stat(file, { bigint: true }))]
    return [file, fields(stat)]
  } catch (error: any) { if (error?.code === 'ENOENT') return [file, null]; throw error }
}

/** 只读目录/文件元数据，不读取任何聊天正文。使用纳秒 mtime/ctime，包含候选路径集合。 */
export async function historySourceFingerprint(sessions: string[], archiveRoot: string, claudeRoot: string, cwd?: string): Promise<string> {
  const ids = [...new Set(sessions)].sort()
  if (ids.some(id => !UUID.test(id))) throw new Error('历史来源会话编号无效')
  const result: any[] = [['schema', 2], ['claudeRoot', claudeRoot], ['archiveRoot', archiveRoot]]
  // SDK 先解析 cwd 的实际路径再选择项目分支；父目录链接重定向也必须使近页失效。
  // 不包含目录 mtime/ctime：工作区内无关文件变动不应触发完整历史重建。
  if (cwd) {
    try {
      const actual = await fs.realpath(cwd), stat = await fs.stat(actual, { bigint: true })
      result.push(['cwd', cwd, actual, String(stat.dev), String(stat.ino), String(stat.mode)])
    } catch (error: any) { if (error?.code === 'ENOENT') result.push(['cwd', cwd, null]); else throw error }
  } else result.push(['cwd', null])
  // 与独立存档同样禁止其 data/conversations 目录软链接。
  for (const dir of [join(archiveRoot, 'data'), join(archiveRoot, 'data', 'conversations')]) {
    await stamp(dir, true)
  }
  for (const id of ids) result.push(await stamp(join(archiveRoot, 'data', 'conversations', `${id.toLowerCase()}.jsonl`), true))
  const projects = join(claudeRoot, 'projects')
  // 不将 projects 目录 mtime 纳入指纹：其它任务创建目录不应导致当前任务全文重建。
  // 每次重新枚举，新增/删除的同 sid 候选文件仍会被发现。
  const root = await fs.realpath(projects).catch((error: any) => { if (error?.code === 'ENOENT') return undefined; throw error })
  result.push(['projects', root ?? null])
  if (!root) return JSON.stringify(result)
  const entries = await fs.readdir(projects, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  let count = 0
  for (const entry of entries) {
    if (++count % 32 === 0) await tick()
    let directory = entry.isDirectory()
    if (entry.isSymbolicLink()) {
      try { directory = (await fs.stat(join(projects, entry.name))).isDirectory() }
      catch (error: any) { if (error?.code !== 'ENOENT') throw error }
    }
    if (!directory) continue // SDK 可能直接按 cwd 跟随项目目录链接，也必须检查其来源。
    for (const id of ids) {
      const file = join(projects, entry.name, `${id}.jsonl`), value = await stamp(file)
      if (value[1] !== null) result.push(value)
    }
  }
  return JSON.stringify(result)
}
