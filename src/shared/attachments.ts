// 随消息附上的本机文件（表格、文档、压缩包、文件夹……）
// Claude Code 本来就是按路径读文件的：这里把文件的绝对路径写进消息里的一个独立文本块，
// Claude 需要时自己用 Read / 脚本去读；界面上再把这个块解析回文件标签，不显示原文。
import { baseNameOf } from './files'

export interface FileAttachment {
  path: string
  name: string
  size?: number
  isDir?: boolean
  /** 图片：内容已经作为图片附在消息里，这里只是顺带告诉 Claude 原文件在哪 */
  inline?: boolean
}

export const ATT_TAG = 'deskcode-attachments'
const DIR_MARK = ' (folder)'
const INLINE_MARK = ' (image, also attached inline above)'
export const MAX_ATTACHMENTS = 20
/** 可以直接作为图片发给模型的格式（Claude 只接受这四种）；其他图片（HEIC、SVG、TIFF…）按普通文件附上 */
export const INLINE_IMAGE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
export const INLINE_MIME = new Set(Object.values(INLINE_IMAGE))
export const INLINE_IMAGE_MAX = 3.75 * 1024 * 1024 // 接口限制单张 5 MB（按 base64 计）；更大的图片按普通文件附上，由 Claude 自己读取（会自动缩放）

export function buildAttachmentBlock(files: FileAttachment[]): string {
  const lines = files.map((f) => `- ${f.path}${f.isDir ? DIR_MARK : f.inline ? INLINE_MARK : ''}`)
  return [
    `<${ATT_TAG}>`,
    'The user attached these local files to this message (absolute paths). Read them when needed: plain text such as CSV/JSON/code can be read directly; for binary formats such as Excel, Word or PowerPoint use a suitable tool or a short script. Work on them in place; do not copy, move or modify them unless the user asks.',
    ...lines,
    `</${ATT_TAG}>`
  ].join('\n')
}

const BLOCK_RE = new RegExp(`<${ATT_TAG}>([\\s\\S]*?)</${ATT_TAG}>`, 'g')
const TAIL_RE = new RegExp(`<${ATT_TAG}>[\\s\\S]*$`)

/** 标题、摘要等只显示正文：去掉附件块（包括被截断、只剩开头的附件块） */
export function stripAttachmentText(text: string): string {
  if (!text || !text.includes(`<${ATT_TAG}>`)) return text
  return text.replace(BLOCK_RE, ' ').replace(TAIL_RE, ' ').replace(/\s+/g, ' ').trim()
}

/** 从用户消息文本里取出附件块：返回去掉附件块后的正文和附件列表 */
export function extractAttachments(text: string): { text: string; files: FileAttachment[] } {
  if (!text || !text.includes(`<${ATT_TAG}>`)) return { text, files: [] }
  const files: FileAttachment[] = []
  const rest = text.replace(BLOCK_RE, (_m, body: string) => {
    for (const raw of body.split('\n')) {
      const line = raw.trim()
      if (!line.startsWith('- ')) continue
      let p = line.slice(2)
      let isDir = false
      let inline = false
      if (p.endsWith(DIR_MARK)) (isDir = true), (p = p.slice(0, -DIR_MARK.length))
      else if (p.endsWith(INLINE_MARK)) (inline = true), (p = p.slice(0, -INLINE_MARK.length))
      if (p) files.push({ path: p, name: baseNameOf(p.replace(/[\\/]+$/, '')) || p, isDir, inline })
    }
    return ''
  })
  return { text: rest.trim(), files }
}
