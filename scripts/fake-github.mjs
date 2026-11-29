#!/usr/bin/env node
// 仅用于自动化测试：模拟 GitHub Releases API + 资源下载。
// 用法：node scripts/fake-github.mjs [端口，默认 8790]
// 场景通过 /tmp/fakegh.json 控制（每次请求都会重新读取，改了立刻生效）：
// {
//   "version": "0.2.0",          // 最新版本（tag 会写成 v0.2.0）
//   "notes": "## 更新内容\n- ...", // Release 说明（Markdown）
//   "digest": "digest|sums|none|bad",  // 校验值来源：asset.digest / SHA256SUMS.txt / 没有 / 故意写错
//   "token": "",                  // 非空 = 模拟私有仓库：必须带 Bearer token，否则 404
//   "chunkDelayMs": 40,           // 每 256KB 的延迟，用来拉长下载时间
//   "corrupt": false,             // 下载内容被篡改（校验应失败）
//   "noAsset": false,             // 发布里没有适合本机的安装包
//   "status": 0,                  // 非 0 = 让 releases/latest 直接返回该状态码
//   "apiRateLimited": false,      // 模拟接口匿名额度用完（403 + x-ratelimit-remaining: 0）
//   "webDown": false,             // 模拟备用通道（网页地址 / raw）也连不上
//   "sizeMB": 24,                 // 假安装包里随机数据的大小
//   --- 下载健壮性测试（v0.3.1 起）---
//   "redirect": false,            // /dl 和 /api/asset 先 302 到 /cdn/<名字>?exp=…（模拟 GitHub 的签名下载地址）
//   "signTtlMs": 600000,          // 签名地址有效期，过期返回 403
//   "noRange": false,             // 忽略 Range 请求头（总是 200 整个文件）
//   "dropRate": 0,                // 每发送 256KB 时按这个概率直接掐断连接（模拟 ERR_CONNECTION_RESET 等）
//   "stallRate": 0, "stallMs": 40000, // 按概率卡住不发数据（模拟连接假死）
//   "killAllEveryMs": 0,          // 每隔这么久把所有下载连接一起掐断（模拟 ERR_NETWORK_CHANGED：网络切换时所有连接同时断开）
//   "blackhole": false,           // 安装包连接一直不回应
//   "mirrors": {"mirror": {"chunkDelayMs": 5, "down": false, "corruptAll": false, "noRange": false}} // /mirror/<地址>、/mirror2/<地址> 的行为
// }
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync, chmodSync, statSync, createReadStream } from 'node:fs'
import { join } from 'node:path'

const PORT = Number(process.argv[2] || process.env.PORT || 8790)
const BASE = `http://127.0.0.1:${PORT}`
const WORK = '/tmp/fakegh'
const CFG = '/tmp/fakegh.json'
const LOG = '/tmp/fakegh.log'
mkdirSync(WORK, { recursive: true })

const cfg = () => {
  let c = {}
  try { c = JSON.parse(readFileSync(CFG, 'utf8')) } catch {}
  return { version: '0.2.0', notes: '## 0.2.0\n- 修复多个审批卡片挤在一起的问题\n- 新增版本检查与自动更新', digest: 'digest', token: '', chunkDelayMs: 40, corrupt: false, noAsset: false, status: 0, sizeMB: 24, ...c }
}
const log = (s) => appendFileSync(LOG, `${new Date().toISOString()} ${s}\n`)

// 造一个带 DeskCode.app 结构的假安装包（和真实 mac 包同样的层级），里面的可执行文件会打印版本号
const zipCache = new Map()
function zipFor(version, sizeMB) {
  const name = `DeskCode-${version}-linux-x64.zip`
  const key = `${version}-${sizeMB}`
  if (zipCache.has(key)) return zipCache.get(key)
  const root = join(WORK, `build-${version}`)
  rmSync(root, { recursive: true, force: true })
  const macos = join(root, 'DeskCode.app', 'Contents', 'MacOS')
  mkdirSync(macos, { recursive: true })
  mkdirSync(join(root, 'DeskCode.app', 'Contents', 'Resources'), { recursive: true })
  writeFileSync(join(macos, 'DeskCode'), `#!/bin/sh\necho "DeskCode fake ${version}"\n`)
  chmodSync(join(macos, 'DeskCode'), 0o755)
  writeFileSync(join(root, 'DeskCode.app', 'Contents', 'Info.plist'), `<plist><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>\n`)
  writeFileSync(join(root, 'DeskCode.app', 'Contents', 'Resources', 'payload.bin'), randomBytes(sizeMB * 1024 * 1024))
  const zip = join(WORK, name)
  rmSync(zip, { force: true })
  execFileSync('zip', ['-ryqX', zip, 'DeskCode.app'], { cwd: root })
  const sha = createHash('sha256').update(readFileSync(zip)).digest('hex')
  const r = { name, zip, sha, size: statSync(zip).size }
  zipCache.set(key, r)
  return r
}

function release(c) {
  const z = zipFor(c.version, c.sizeMB)
  const asset = (name, size, extra = {}) => ({ name, size, url: `${BASE}/api/asset/${name}`, browser_download_url: `${BASE}/dl/${name}`, ...extra })
  const assets = [asset(`DeskCode-${c.version}-mac-arm64.zip`, 1000), asset(`DeskCode-${c.version}-win-x64.zip`, 1000)]
  if (!c.noAsset) {
    const digest = c.digest === 'digest' ? `sha256:${z.sha}` : c.digest === 'bad' ? `sha256:${'0'.repeat(64)}` : null
    assets.push(asset(z.name, z.size, { digest }))
  }
  if (c.digest === 'sums') assets.push(asset('SHA256SUMS.txt', 100))
  return { tag_name: `v${c.version}`, name: `DeskCode v${c.version}`, body: c.notes, html_url: `https://github.com/fake/deskcode/releases/tag/v${c.version}`, published_at: '2026-11-27T04:00:00Z', draft: false, prerelease: false, assets }
}

// 正在传输安装包的连接（用于模拟“网络切换时所有连接同时断开”）
const active = new Set()
let lastKillAll = Date.now()
setInterval(() => {
  const c = cfg()
  if (!c.killAllEveryMs || Date.now() - lastKillAll < c.killAllEveryMs) return
  lastKillAll = Date.now()
  if (active.size) log(`KILL-ALL ${active.size} connections (simulated network change)`)
  for (const sock of active) sock.destroy()
}, 200).unref()

/** 发送安装包：支持 Range、按连接限速、按概率断开 / 卡住 */
function serveFile(req, res, z, o) {
  const size = z.size
  let start = 0
  let end = size - 1
  let status = 200
  const rh = req.headers.range
  if (rh && !o.noRange) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rh)
    if (m) {
      if (m[1] === '') (start = Math.max(0, size - Number(m[2]))), (end = size - 1)
      else (start = Number(m[1])), (end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1))
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` })
        return res.end()
      }
      status = 206
    }
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Accept-Ranges': 'bytes' })
    return res.end()
  }
  if (o.blackhole) {
    // 连上了但一直不回应（模拟被墙 / 假死的连接）
    log('BLACKHOLE')
    active.add(res.socket)
    res.on('close', () => active.delete(res.socket))
    return
  }
  const h = { 'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' }
  if (status === 206) h['Content-Range'] = `bytes ${start}-${end}/${size}`
  res.writeHead(status, h)
  const sock = res.socket
  active.add(sock)
  const stream = createReadStream(z.zip, { start, end, highWaterMark: 256 * 1024 })
  let pos = start
  let firstOut = true
  stream.on('data', (chunk) => {
    if (o.corruptAll && firstOut) {
      // 每个响应的第一个字节都被改掉（模拟不可信的镜像）
      chunk = Buffer.from(chunk)
      chunk[0] ^= 0xff
    }
    firstOut = false
    if (o.corrupt && pos <= 100 && pos + chunk.length > 100) {
      chunk = Buffer.from(chunk)
      chunk[100 - pos] ^= 0xff
    }
    pos += chunk.length
    if (o.dropRate && Math.random() < o.dropRate) {
      log(`DROP at ${pos}`)
      stream.destroy()
      return sock.destroy()
    }
    stream.pause()
    const stall = o.stallRate && Math.random() < o.stallRate
    if (stall) log(`STALL at ${pos}`)
    res.write(chunk, () => setTimeout(() => stream.resume(), stall ? o.stallMs || 40000 : o.chunkDelayMs || 0))
  })
  stream.on('end', () => res.end())
  res.on('close', () => {
    active.delete(sock)
    stream.destroy()
  })
}

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

createServer((req, res) => {
  const c = cfg()
  const url = new URL(req.url, BASE)
  // 模拟“下载加速前缀”：/mirror/<原始完整地址> 等价于访问原始地址
  const mm = /^\/(mirror\d*)\/https?:\/?\/?[^/]+(\/.+)$/.exec(url.pathname)
  let via = ''
  if (mm) { via = mm[1]; url.pathname = mm[2] }
  const mcfg = via ? { chunkDelayMs: c.chunkDelayMs, ...((c.mirrors || {})[via] || {}) } : null
  if (mcfg?.down) { log(`${via} down`); return res.socket.destroy() }
  log(`${req.method} ${url.pathname}${url.search} auth=${req.headers.authorization ? 'yes' : 'no'} accept=${req.headers.accept || ''}${req.headers.range ? ` range=${req.headers.range}` : ''}${via ? ` via=${via}` : ''} active=${active.size}`)
  const auth = req.headers.authorization || ''
  const needAuth = () => {
    if (!c.token) return false
    if (!auth) return send(res, 404, { message: 'Not Found' }), true
    if (auth !== `Bearer ${c.token}`) return send(res, 401, { message: 'Bad credentials' }), true
    return false
  }
  // ---- 备用通道（网页地址，不占接口额度）：发布页跳转 / 发布附件 / raw 原文件
  const web = /^\/(?:raw\/)?[^/]+\/[^/]+\/(?:releases\/|v)/.test(url.pathname) && !url.pathname.startsWith('/repos/')
  if (web && c.webDown) return send(res, 503, 'web down', 'text/plain')
  const wl = /^\/([^/]+)\/([^/]+)\/releases\/latest$/.exec(url.pathname)
  if (wl && !url.pathname.startsWith('/repos/')) { res.writeHead(302, { Location: `${BASE}/${wl[1]}/${wl[2]}/releases/tag/v${c.version}` }); return res.end() }
  if (/^\/[^/]+\/[^/]+\/releases\/tag\/[^/]+$/.test(url.pathname)) return send(res, 200, `<html>release page</html>`, 'text/html')
  const wr = /^\/raw\/[^/]+\/[^/]+\/([^/]+)\/CHANGELOG\.md$/.exec(url.pathname)
  if (wr) return send(res, 200, `# 更新记录\n## ${c.version}\n**新增**\n- 这段更新内容来自 CHANGELOG.md（备用通道）\n## 0.2.5\n- 中间版本 0.2.5 的改动\n## 0.1.5\n- 中间版本 0.1.5 的改动\n## 0.1.0\n- 更早的版本（不应出现）\n`, 'text/plain')
  const wd = /^\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/(.+)$/.exec(url.pathname)
  if (wd) url.pathname = `/dl/${wd[1]}`
  if (/^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(url.pathname)) {
    if (c.apiRateLimited) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 1800) })
      return res.end(JSON.stringify({ message: "API rate limit exceeded for 203.0.113.7. (But here's the good news: Authenticated requests get a higher rate limit.)" }))
    }
    if (c.status) return send(res, c.status, { message: 'forced' })
    if (needAuth()) return
    return send(res, 200, release(c))
  }
  const m = /^\/(dl|api\/asset)\/(.+)$/.exec(url.pathname)
  if (m) {
    const isApi = m[1] === 'api/asset'
    if (isApi && needAuth()) return
    if (isApi && !(req.headers.accept || '').includes('application/octet-stream')) return send(res, 415, { message: 'need octet-stream' })
    const name = decodeURIComponent(m[2])
    if (name === 'SHA256SUMS.txt') {
      const z = zipFor(c.version, c.sizeMB)
      return send(res, 200, `${c.noAsset ? '' : `${z.sha}  ${z.name}\n`}${'a'.repeat(64)}  DeskCode-${c.version}-mac-arm64.zip\n`, 'text/plain')
    }
    if (name !== zipFor(c.version, c.sizeMB).name) return send(res, 404, 'no such asset', 'text/plain')
    const z = zipFor(c.version, c.sizeMB)
    if (c.redirect && !via) {
      res.writeHead(302, { Location: `${BASE}/cdn/${encodeURIComponent(name)}?exp=${Date.now() + (c.signTtlMs || 600000)}` })
      return res.end()
    }
    return serveFile(req, res, z, via ? { ...c, ...mcfg, dropRate: mcfg.dropRate ?? 0, stallRate: mcfg.stallRate ?? 0 } : c)
  }
  const cdn = /^\/cdn\/(.+)$/.exec(url.pathname)
  if (cdn) {
    const exp = Number(url.searchParams.get('exp'))
    if (!exp || Date.now() > exp) return send(res, 403, '<Error><Code>AuthenticationFailed</Code><Message>Signature not valid in the specified time frame</Message></Error>', 'application/xml')
    const z = zipFor(c.version, c.sizeMB)
    if (decodeURIComponent(cdn[1]) !== z.name) return send(res, 404, 'BlobNotFound', 'text/plain')
    return serveFile(req, res, z, c)
  }
  send(res, 404, { message: 'Not Found' })
}).listen(PORT, '127.0.0.1', () => console.log(`fake github on ${BASE}`))
