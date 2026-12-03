#!/usr/bin/env node
// 在 Linux 构建主机上验收两平台成品。验证文件与架构，不等同于双平台真机运行。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const asar = require('@electron/asar')
const version = require('./package.json').version
const release = join(root, 'release')
const tmp = mkdtempSync(join(tmpdir(), 'deskcode-terminal-pack-'))
const base = `DeskCode-${version}`
const names = ['mac-arm64.dmg','mac-arm64.pkg','mac-arm64.zip','win-x64-setup.exe','win-x64.zip'].map(n => `${base}-${n}`)
const digest = async file => { const h = createHash('sha256'); for await (const chunk of createReadStream(file)) h.update(chunk); return h.digest('hex') }
const run = (bin, args, encoding) => execFileSync(bin, args, { encoding, maxBuffer: 128 * 1024 * 1024 })
const entries = b => b.split(/\r?\n/).filter(Boolean)
const forbidden = /@anthropic-ai\/|@modelcontextprotocol\/sdk|CLAUDE_AGENT_SDK_CLIENT_APP|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|pathToClaudeCodeExecutable|\.claude\/projects/i
function checkArch(data, mac, file) {
  if (mac) {
    const magic = data.readUInt32BE(0)
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      const stride = magic === 0xcafebabe ? 20 : 32
      const types = Array.from({length: data.readUInt32BE(4)}, (_, i) => data.readUInt32BE(8+i*stride))
      assert(types.includes(0x0100000c), `通用二进制中缺 arm64：${file}`)
    } else {
      assert.equal(data.readUInt32LE(0),0xfeedfacf,`不是 64 位 Mach-O：${file}`)
      assert.equal(data.readUInt32LE(4),0x0100000c,`不是 arm64：${file}`)
    }
  } else {
    assert.equal(data.toString('ascii',0,2),'MZ',file); const pe = data.readUInt32LE(0x3c)
    assert.equal(data.readUInt32LE(pe),0x4550,file); assert.equal(data.readUInt16LE(pe+4),0x8664,`不是 x64：${file}`)
  }
}
try {
  const checks = entries(readFileSync(join(release, 'SHA256SUMS.txt'), 'utf8')).map(l => l.trim().split(/\s+/))
  assert.deepEqual(checks.map(([,n])=>n).sort(), [...names].sort())
  for (const [h,n] of checks) { assert.equal(await digest(join(release,n)), h, n); console.log(`摘要一致：${n}`) }
  const winPayload = new Map()
  for (const [suffix, a] of [['mac-arm64','DeskCode.app/Contents/Resources/app.asar'],['win-x64','resources/app.asar']]) {
    const zip = join(release, `${base}-${suffix}.zip`); const mac = suffix === 'mac-arm64'
    run('unzip',['-tqq',zip]); const listing = entries(run('unzip',['-Z1',zip],'utf8'))
    assert(!listing.some(n=>forbidden.test(n)), '发布包中有模型 SDK')
    run('unzip',['-qo',zip,a,'-d',tmp]); const archive = join(tmp,a)
    const members = asar.listPackage(archive).map(x=>x.replace(/^[/\\]/,''))
    assert(!members.some(n=>forbidden.test(n)), '应用归档中有模型 SDK')
    const pkg = JSON.parse(asar.extractFile(archive,'package.json')); assert.equal(pkg.version,version)
    assert(!forbidden.test(JSON.stringify(pkg.dependencies)), '应用声明含有模型依赖')
    const built = members.filter(m=>m.startsWith('out/') && /\.(js|cjs|html|css)$/.test(m))
    assert(built.includes('out/main/index.js') && built.includes('out/preload/index.js') && built.includes('out/renderer/index.html'))
    for(const m of built) { const shipped = asar.extractFile(archive,m); assert.deepEqual(shipped,readFileSync(join(root,m)),m); if (/\.c?js$/.test(m)) assert(!forbidden.test(shipped.toString()),`${m} 仍含旧专用引擎或凭证配置代码`) }
    const native = listing.filter(n=>/pty/i.test(n) && /\.(node|dll|exe)$|\/spawn-helper$/.test(n) && !/\/(?:linux-|win32-arm64|darwin-x64|win32-ia32)/i.test(n))
    const good = []
    for(const n of native) {
      // 包可同时带有其他系统的预编译库，但仅匹配本目标的可用库。
      if (mac ? /win32|\\win-|\/win-|\.exe$|\.dll$/i.test(n) : /darwin|\/mac-|spawn-helper$/i.test(n)) continue
      const bytes=run('unzip',['-p',zip,n]); checkArch(bytes,mac,n); good.push(n)
      if (!mac) winPayload.set(n,createHash('sha256').update(bytes).digest('hex'))
      if (n.endsWith('/spawn-helper')) { run('unzip',['-qo',zip,n,'-d',tmp]); assert(statSync(join(tmp,n)).mode & 0o111,'macOS 的 spawn-helper 缺少执行权限') }
    }
    assert(good.some(n=>n.endsWith('.node')), `${suffix} 缺少原生终端模块`)
    if (mac) assert(good.some(n=>n.endsWith('/spawn-helper')), 'macOS 缺少终端启动助手')
    else winPayload.set(a,await digest(archive))
    console.log(`${suffix}：归档完整、构建一致、无旧 SDK；目标终端模块 ${good.length} 个`)
  }
  const setup=join(release,`${base}-win-x64-setup.exe`)
  run('7z',['e','-y',`-o${tmp}`,setup,'$PLUGINSDIR/app-64.7z']); assert(existsSync(join(tmp,'app-64.7z')))
  for(const [n,sha] of winPayload) { run('7z',['x','-y',`-o${join(tmp,'nsis')}`,join(tmp,'app-64.7z'),n]); assert.equal(await digest(join(tmp,'nsis',n)),sha,n) }
  console.log('Windows 安装器：主程序内容及终端模块与免安装包逐字节一致。')
} finally {rmSync(tmp,{recursive:true,force:true})}
