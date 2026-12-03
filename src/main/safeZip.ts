import { posix } from 'node:path'
import JSZip from 'jszip'

/** 对 Office 预览和更新 ZIP 都在格式解析 / 系统解压前做预算与路径校验。 */
export async function validateZip(buffer: Buffer, limits: { entries: number; total: number; entry: number; symlinks: boolean }) {
  if (buffer.length < 22) throw new Error('ZIP 文件不完整')
  let end = -1
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50 && offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length) { end = offset; break }
  }
  if (end < 0 || buffer.readUInt16LE(end + 4) !== 0 || buffer.readUInt16LE(end + 6) !== 0) throw new Error('不支持的 ZIP 结构')
  const count = buffer.readUInt16LE(end + 10)
  const directorySize = buffer.readUInt32LE(end + 12)
  const directoryStart = buffer.readUInt32LE(end + 16)
  if (count === 0xffff || directoryStart === 0xffffffff || directorySize === 0xffffffff) throw new Error('不支持 ZIP64；请手动处理文件')
  if (count > limits.entries || directoryStart + directorySize > end) throw new Error('ZIP 文件条目过多或目录无效')
  let offset = directoryStart
  let total = 0
  const paths = new Set<string>()
  const links: string[] = []
  const intervals: [number, number][] = []
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP 中央目录无效')
    const flags = buffer.readUInt16LE(offset + 8)
    const method = buffer.readUInt16LE(offset + 10)
    const compressed = buffer.readUInt32LE(offset + 20)
    const size = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const next = offset + 46 + nameLength + extraLength + commentLength
    if (next > directoryStart + directorySize || flags & 1 || ![0, 8].includes(method)) throw new Error('不支持加密或损坏的 ZIP')
    const nameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength)
    const name = decoder.decode(nameBytes)
    if (!name || /[\\\x00\r\n:]/.test(name) || name.startsWith('/') || name.split('/').includes('..') || posix.normalize(name).startsWith('../')) throw new Error('ZIP 包含不安全的文件路径')
    const key = posix.normalize(name).replace(/\/$/, '').toLowerCase()
    if (paths.has(key)) throw new Error('ZIP 包含重复的文件路径')
    paths.add(key)
    // 系统解压器可能读取本地头而非中央目录，必须避免两者指向不同路径。
    const local = buffer.readUInt32LE(offset + 42)
    if (local + 30 > directoryStart || buffer.readUInt32LE(local) !== 0x04034b50) throw new Error('ZIP 本地文件头无效')
    const localNameLength = buffer.readUInt16LE(local + 26)
    const localExtraLength = buffer.readUInt16LE(local + 28)
    const contentStart = local + 30 + localNameLength + localExtraLength
    if (contentStart + compressed > directoryStart || !nameBytes.equals(buffer.subarray(local + 30, local + 30 + localNameLength)) || buffer.readUInt16LE(local + 6) !== flags || buffer.readUInt16LE(local + 8) !== method) throw new Error('ZIP 本地头与目录不一致')
    intervals.push([local, contentStart + compressed])
    total += size
    if (size > limits.entry || total > limits.total || size === 0xffffffff) throw new Error('ZIP 解压后超过安全预算')
    const mode = buffer.readUInt32LE(offset + 38) >>> 16
    if ((mode & 0xf000) === 0xa000) {
      if (!limits.symlinks || size > 4096) throw new Error('文件不允许符号链接')
      links.push(name)
    } else if (mode & 0xf000 && ![0x8000, 0x4000].includes(mode & 0xf000)) throw new Error('ZIP 不允许设备或特殊文件')
    offset = next
  }
  if (offset !== directoryStart + directorySize) throw new Error('ZIP 目录长度不匹配')
  intervals.sort((a, b) => a[0] - b[0])
  for (let i = 1; i < intervals.length; i++) if (intervals[i][0] < intervals[i - 1][1]) throw new Error('ZIP 文件条目内容重叠')
  if (links.length) {
    const zip = await JSZip.loadAsync(buffer)
    const targets = new Map<string, string>()
    for (const name of links) {
      const target = await zip.file(name)!.async('string')
      if (!target || target.startsWith('/') || /[\\\x00\r\n:]/.test(target)) throw new Error('ZIP 符号链接越过解压边界')
      const linkKey = posix.normalize(name).toLowerCase()
      // 禁止其它条目经由符号链接目录写入；正常 .app 的实体版本目录仍可保留别名链接。
      for (const item of paths) if (item.startsWith(linkKey + '/')) throw new Error('ZIP 文件位于符号链接目录下')
      targets.set(posix.normalize(name), target)
    }
    for (const name of links) {
      const segments = [...posix.dirname(name).split('/'), ...targets.get(posix.normalize(name))!.split('/')]
      const stack: string[] = []
      let expansions = 0
      while (segments.length) {
        const part = segments.shift()!
        if (!part || part === '.') continue
        if (part === '..') { if (!stack.length) throw new Error('ZIP 符号链接越过解压边界'); stack.pop(); continue }
        const key = [...stack, part].join('/')
        const target = targets.get(key)
        if (target) { if (++expansions > 100) throw new Error('ZIP 符号链接存在循环'); segments.unshift(...target.split('/')) }
        else stack.push(part)
      }
    }
  }
}
