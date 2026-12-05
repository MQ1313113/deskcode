// 新建项目：文件夹名校验（主进程与渲染进程共用，保证 Mac / Windows 两边都能用的名字）

const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i
export const PROJECT_NAME_MAX = 80

/** 返回错误说明；名字可用时返回 null */
export function projectNameError(raw: string): string | null {
  const name = raw ?? ''
  if (!name.trim()) return '请输入项目名称'
  if (name !== name.trim()) return '名称开头或结尾不能有空格'
  if (name === '.' || name === '..') return '名称不能是「.」或「..」'
  const bad = name.match(ILLEGAL)
  if (bad) return bad[0] < ' ' ? '名称里不能有控制字符' : `名称里不能有「${bad[0]}」（不能使用 < > : " / \\ | ? *）`
  if (name.startsWith('.')) return '名称不能以「.」开头（这样的文件夹会被系统隐藏）'
  if (name.endsWith('.')) return '名称不能以「.」结尾（Windows 不支持）'
  if (RESERVED.test(name)) return `「${name}」是 Windows 保留名称，请换一个`
  if ([...name].length > PROJECT_NAME_MAX) return `名称太长（最多 ${PROJECT_NAME_MAX} 个字符）`
  return null
}

/** 新建项目时写入的 CLAUDE.md：Claude Code 每次在该目录开始会话都会读取 */
export function claudeMdTemplate(name: string, intro: string): string {
  const body = intro.trim()
  return [
    `# ${name}`,
    '',
    '## 项目简介',
    '',
    body || '（在这里描述项目要做什么、使用的技术栈和约定。Claude Code 每次在这个文件夹里开始会话都会先读取本文件。）',
    '',
    '## 约定',
    '',
    '- （例如：代码风格、常用的构建 / 测试命令、不要改动的目录）',
    ''
  ].join('\n')
}
