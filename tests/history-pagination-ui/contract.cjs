const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
// Only parses the real shared protocol. Never loads production main or SDK.
function readContract() {
  const filename = path.resolve(__dirname, '../../src/shared/history.ts')
  assert.ok(fs.existsSync(filename), '分页 shared/history.ts 尚未就绪；请等父代理通知，不是生产失败')
  const source = fs.readFileSync(filename, 'utf8')
  // Installed TypeScript 7 package only exports version metadata; use the already
  // installed Babel parser, not a download or a production runtime import.
  const ast = require('@babel/parser').parse(source, { sourceType: 'module', plugins: ['typescript'] })
  const interfaces = {}
  let expired
  for (const statement of ast.program.body) {
    const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    if (node?.type === 'TSInterfaceDeclaration') interfaces[node.id.name] = node.body.body.filter(m => m.type === 'TSPropertySignature').map(m => ({ name: m.key.name || m.key.value, optional: !!m.optional, type: m.typeAnnotation ? source.slice(m.typeAnnotation.start + 1, m.typeAnnotation.end).trim() : undefined }))
    if (node?.type === 'VariableDeclaration') for (const d of node.declarations) if (d.id.name === 'HISTORY_CURSOR_EXPIRED' && d.init?.type === 'StringLiteral') expired = d.init.value
  }
  for (const name of ['HistoryRequest', 'HistoryPage', 'HistoryUser']) assert.ok(interfaces[name], '协议接口未就绪：' + name)
  assert.ok(expired, '缺少协议游标过期常量')
  const names = name => interfaces[name].map(p => p.name)
  // This fixture is intentionally versioned to the observed contract; drift blocks the harness.
  assert.deepEqual(names('HistoryRequest'), ['before', 'target', 'refresh'], '真实请求协议变化，需适配测试；不是生产失败')
  assert.deepEqual(names('HistoryPage'), ['messages', 'before', 'hasMore', 'revision', 'users', 'warnings', 'targetFound', 'start', 'end', 'total'], '真实回包协议变化，需适配测试；不是生产失败')
  assert.deepEqual(names('HistoryUser'), ['kind', 'id', 'text', 'images', 'files', 'ts', 'sessionId'], '真实轻量摘要协议变化，需适配测试')
  return { filename, sha256: crypto.createHash('sha256').update(source).digest('hex'), interfaces, expired }
}
function validateRequest(request = {}, protocol = readContract()) {
  assert.ok(request && typeof request === 'object' && !Array.isArray(request), 'request 必须是对象')
  for (const key of Object.keys(request)) assert.ok(protocol.interfaces.HistoryRequest.some(p => p.name === key), '未知分页请求字段：' + key)
  if (request.before !== undefined) { assert.equal(typeof request.before, 'string'); assert.ok(!request.target && !request.refresh, 'before 不能与 target/refresh 同用') }
  if (request.refresh !== undefined) assert.equal(typeof request.refresh, 'boolean')
  if (request.target !== undefined) {
    assert.ok(request.target && typeof request.target === 'object')
    for (const [key, value] of Object.entries(request.target)) { assert.ok(['id', 'kind', 'q'].includes(key)); assert.equal(typeof value, 'string') }
  }
  return request
}
function validatePage(page, protocol = readContract()) {
  for (const field of protocol.interfaces.HistoryPage) if (!field.optional) assert.ok(Object.hasOwn(page, field.name), '夹具漏真实协议字段：' + field.name)
  for (const key of Object.keys(page)) assert.ok(protocol.interfaces.HistoryPage.some(p => p.name === key), '夹具未知回包字段：' + key)
  for (const key of ['messages', 'users', 'warnings']) assert.ok(Array.isArray(page[key]))
  assert.equal(typeof page.revision, 'string'); assert.ok(page.before === null || typeof page.before === 'string'); assert.equal(typeof page.hasMore, 'boolean')
  assert.equal(page.hasMore, page.before !== null)
  assert.ok(Number.isInteger(page.start) && Number.isInteger(page.end) && Number.isInteger(page.total) && page.start >= 0 && page.end >= page.start && page.total >= page.end)
  for (const u of page.users) {
    for (const key of Object.keys(u)) assert.ok(protocol.interfaces.HistoryUser.some(p => p.name === key), '目录未知字段：' + key)
    assert.equal(u.kind, 'user'); assert.equal(typeof u.id, 'string'); assert.equal(typeof u.text, 'string'); assert.ok(u.text.length <= 240); assert.equal(typeof u.images, 'number')
    assert.ok(!Object.hasOwn(u, 'message') && !Object.hasOwn(u, 'content'), '导航不得携带原消息正文/图片')
  }
  return page
}
module.exports = { readContract, validateRequest, validatePage }
