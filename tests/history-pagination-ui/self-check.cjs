const assert = require('node:assert/strict')
const { makeFixture, historyRows } = require('./ipc-fixture.cjs')
const { readContract, validateRequest } = require('./contract.cjs')
async function selfCheck() {
  const protocol = readContract(), f = makeFixture({ root: '/offline-check-only', version: 'check-only', userData: '/offline-check-only/profile' })
  f.wc = { send() {} }
  const first = await f.handlers['tasks:historyPage']('a')
  assert.equal(first.users.length, 120); assert.equal(first.messages.length, 60); assert.equal(first.start, 180); assert.equal(first.end, 240); assert.equal(first.total, 240); assert.equal(first.hasMore, true)
  assert.equal(first.messages[0].uuid, 'a-u-091'); assert.equal(first.messages.at(-1).uuid, 'a-ai-120')
  const all = [...first.messages], revisions = []
  let next = first
  while (next.before) { next = await f.handlers['tasks:historyPage']('a', { before: next.before }); revisions.push(next.revision); all.unshift(...next.messages) }
  assert.equal(next.start, 0); assert.equal(next.hasMore, false); assert.equal(all.length, 240); assert.equal(new Set(all.map(m => m.uuid)).size, 240); assert.ok(revisions.every(r => r === first.revision))
  f.histories.a.push(...historyRows('append-only', 2))
  const stable = f.page('a', { before: first.before }); assert.equal(stable.total, 240); assert.equal(stable.revision, first.revision)
  const refreshed = f.page('a', { refresh: true }); assert.equal(refreshed.total, 244); assert.notEqual(refreshed.revision, first.revision)
  const stillOld = f.page('a', { before: first.before }); assert.equal(stillOld.revision, first.revision)
  const target = f.page('a', { target: { id: 'a-u-005', kind: 'u' } }); assert.equal(target.targetFound, true); assert.equal(target.messages.length, 60); assert.equal(target.start, 0); assert.ok(target.messages.some(m => m.uuid === 'a-u-005'))
  const search = f.page('a', { target: { q: 'a-needle-006', kind: 'u' } }); assert.equal(search.targetFound, true); assert.ok(search.messages.some(m => m.uuid === 'a-u-006'))
  const missed = f.page('a', { target: { id: 'nonexistent' } }); assert.equal(missed.targetFound, false); assert.equal(missed.end, refreshed.end)
  assert.throws(() => validateRequest({ before: first.before, target: { id: 'a' } }, protocol), /不能/); assert.throws(() => validateRequest({ unknown: true }, protocol), /未知/)
  f.expireRevision(first.revision); assert.throws(() => f.page('a', { before: first.before }), new RegExp(protocol.expired))
  f.reset()
  const a = f.holdPage('a', { before: true }), b = f.holdPage('b', {})
  const near = f.page('a'), pa = f.handlers['tasks:historyPage']('a', { before: near.before }), pb = f.handlers['tasks:historyPage']('b')
  let settled = false; pa.then(() => { settled = true }); await Promise.resolve(); assert.equal(settled, false); assert.ok(a.entered && b.entered)
  f.histories.a = []; f.releasePage(a); assert.equal((await pa).messages.length, 60, 'gate捕获调用时快照与后续fixture修改独立')
  const rejection = assert.rejects(pb, /离线受控拒绝/); f.rejectPage(b, '离线受控拒绝'); await rejection; assert.equal(f.pageGates.length, 0)
  f.reset({ histories: { a: historyRows('a', 120, { long: true }), b: [] } }); const long = f.page('a'); assert.ok(long.users.every(u => u.text.length <= 240)); assert.equal(long.messages.length, 60)
  const compatibility = f.holdHistory('a'), pc = f.handlers['tasks:history']('a'); assert.ok(compatibility.entered); f.releaseHistory('a'); assert.equal((await pc).length, 240)
  const result = f.handlers['search:query']({ q: 'a-needle-006', kind: 'all' }); assert.equal(result.hits.length, 1); assert.equal(result.hits[0].id, 'a-u-006')
  return { protocolSha256: protocol.sha256, checks: ['真实协议AST字段', '120轮首次30轮', '完整四页无重复', '固定revision游标及refresh', '目标所在页/找不到回近页', '游标显式过期', '受控页挂起/快照/释放/拒绝', '任务A/B独立', '长文本轻量目录', '兼容history夹具', '全历史静态搜索'] }
}
module.exports = { selfCheck }
