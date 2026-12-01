import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'

export async function localRelease(file, assetName = 'DeskCode-0.3.6-win-x64.zip') {
  const size = statSync(file).size
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
  const requests = []
  let base
  const server = createServer((req, res) => {
    const path = new URL(req.url, base).pathname
    requests.push({ path, method: req.method, range: req.headers.range || '', authorization: Boolean(req.headers.authorization) })
    if (req.headers.authorization) { res.writeHead(401); res.end('测试不接受 Token'); return }
    const send = (code, body, type = 'text/plain; charset=utf-8') => { const b = Buffer.from(body); res.writeHead(code, { 'Content-Type': type, 'Content-Length': b.length }); res.end(req.method === 'HEAD' ? undefined : b) }
    if (path === '/repos/MQ1313113/deskcode/releases/latest') {
      return send(200, JSON.stringify({
        tag_name: 'v0.3.6', name: '本地伪造更新回归', body: '仅用于隔离 Windows 原生回归。',
        html_url: `${base}/MQ1313113/deskcode/releases/tag/v0.3.6`, published_at: '2026-12-01T00:00:00Z',
        assets: [{ name: assetName, size, url: `${base}/api/assets/1`, browser_download_url: `${base}/MQ1313113/deskcode/releases/download/v0.3.6/${assetName}`, digest: `sha256:${digest}` }]
      }), 'application/json')
    }
    if (path.endsWith('/CHANGELOG.md')) return send(200, '# 更新记录\n\n## 0.3.6\n\n中文本地更新。\n\n## 0.3.5\n\n旧版。\n')
    if (path.endsWith('/releases/latest')) { res.writeHead(302, { Location: `${base}/MQ1313113/deskcode/releases/tag/v0.3.6` }); res.end(); return }
    if (path.endsWith('/SHA256SUMS.txt')) return send(200, `${digest}  ${assetName}\n`)
    if (path.endsWith(`/${assetName}`) && !path.startsWith('/assets/')) { res.writeHead(302, { Location: `${base}/assets/${assetName}` }); res.end(); return }
    if (path === `/assets/${assetName}` || path === '/api/assets/1') {
      let start = 0, end = size - 1, code = 200
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
      if (range) { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), end) : end; code = 206 }
      if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return }
      const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 }
      if (code === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`
      res.writeHead(code, headers)
      if (req.method === 'HEAD') return res.end()
      const stream = createReadStream(file, { start, end })
      stream.on('error', () => res.destroy())
      res.on('close', () => stream.destroy())
      stream.pipe(res)
      return
    }
    send(404, '本地回归未提供该地址')
  })
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res) })
  const address = server.address()
  assert.equal(address.address, '127.0.0.1', '不得监听公共网卡')
  base = `http://127.0.0.1:${address.port}`
  return { base, requests, digest, close: () => new Promise((res) => { server.closeAllConnections(); server.close(res) }) }
}
