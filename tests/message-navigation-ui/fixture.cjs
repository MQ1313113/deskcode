// 只复用原离线 IPC；不加载产品 main、SDK 或 CLI。
const { makeFixture: makeBaseFixture } = require('../task-state-ui/ipc-fixture.cjs')
const ts = 1734000000000
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII='
const user = (id, text, extra = {}) => ({ kind: 'user', id, text, images: [], ts, ...extra })
const reply = (id, text) => ({ kind: 'text', id, text, ts })
function navigationItems(cwd) {
  const items = []
  for (let i = 0; i < 56; i++) {
    items.push(user('nav:user:' + i, [4, 35].includes(i) ? '这两条用户正文完全相同，请按消息 ID 定位。' : `我的第 ${i + 1} 条消息：独立消息导航验收。`))
    items.push(reply('nav:assistant:' + i, `助手回复 ${i}：不应出现在我的消息导航。\n\n` + '真实长历史用于检验跳转及滚动位置。'.repeat(8)))
  }
  items.splice(8, 0,
    { kind: 'thinking', id: 'nav:thinking', text: '思考不属于我的消息。', ts },
    { kind: 'notice', id: 'nav:notice', level: 'info', text: '通知不属于我的消息。', ts },
    { kind: 'tool', id: 'nav:tool', name: 'Agent', input: { description: '离线工具记录，不执行命令' }, status: 'done', result: '工具结果不属于我的消息。', children: [user('nav:nested-user', '工具内部嵌套 user 不属于当前对话的我的消息。')], ts },
    { kind: 'session', id: 'nav:session', sessionId: 'offline-session-two', sessionKind: 'fresh', ts },
    { kind: 'turn', id: 'nav:turn', subtype: 'success', isError: false, ts })
  items.push(
    user('nav:image-only', '', { images: [image] }),
    user('nav:file-only', '', { files: [{ path: cwd + '/需求说明.pdf', name: '需求说明.pdf', size: 1024 }] }),
    user('nav:mixed-only', ' \n\t ', { images: [image], files: [{ path: cwd + '/输入数据.csv', name: '输入数据.csv' }] }),
    user('nav:special[42]:"id"', '特殊字符 ID 的消息也必须准确定位。'),
    user('nav:multiline', '  多行摘要第一行\n\t第二行，以及空白规范化。' + '超长摘要内容用于检查省略和溢出。'.repeat(22)))
  return items
}
function makeFixture(options) { return makeBaseFixture(options) }
module.exports = { makeFixture, navigationItems, user, reply }
