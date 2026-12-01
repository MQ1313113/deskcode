// 仅存在于测试临时 app.asar：安全封套 + 自动点击真实渲染器按钮。
// 不替代 updater、IPC handler、退出协调、Electron app.quit 或原生 helper。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, session, shell } = require('electron')
const reportFile = process.env.DC_TEST_ELECTRON_EVENTS
const base = process.env.DC_TEST_RELEASE_BASE
assert.ok(reportFile && base && /^http:\/\/127\.0\.0\.1:\d+$/.test(base), '测试包仅允许绑定 loopback 的本地 release')
assert.ok(process.env.DESKCODE_USERDATA && !process.env.DESKCODE_UPDATE_DRYRUN, '必须隔离用户目录并真实退出/重启')
const report = (event, extra = {}) => fs.appendFileSync(reportFile, JSON.stringify({ event, pid: process.pid, version: app.getVersion(), exe: process.execPath, ts: Date.now(), ...extra }) + '\n')
const localHost = (host) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host).toLowerCase())
const allowed = (url) => { try { const u = new URL(url); return ['file:', 'data:', 'devtools:', 'chrome:', 'about:'].includes(u.protocol) || u.origin === base } catch { return false } }
function deny(kind, target) { report('blocked-external-request', { kind, target: String(target) }); throw new Error(`测试禁止对外请求：${kind} ${target}`) }
const attach = (s) => s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
  if (allowed(details.url)) callback({ cancel: false })
  else { report('blocked-external-request', { kind: 'electron', target: details.url }); callback({ cancel: true }) }
})
app.on('session-created', attach)
app.whenReady().then(() => attach(session.defaultSession))
// Chromium/session 之外的 Node HTTP、fetch、DNS 也不允许绕过隔离。
const socket = require('node:net').Socket.prototype
const originalConnect = socket.connect
socket.connect = function (...args) {
  let first = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (first && typeof first === 'object') {
    if (!first.path && !localHost(first.host || 'localhost')) return deny('node socket', first.host)
  } else if (typeof first === 'number' && typeof args[1] === 'string' && !localHost(args[1])) return deny('node socket', args[1])
  // 字符串形式只允许本机 named pipe / Unix socket，而不是 URL。
  else if (typeof first === 'string' && /^\w+:\/\//.test(first)) return deny('node socket', first)
  return originalConnect.apply(this, args)
}
const dns = require('node:dns')
const lookup = dns.lookup
const isIP = require('node:net').isIP
// 对非本地 IP、域名的 DNS 查询 fail closed；不会调用系统 resolver。
dns.lookup = function (host, ...args) { if (!localHost(host)) return deny('DNS lookup', host); return lookup.call(this, host, ...args) }
for (const name of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'resolveSrv', 'reverse']) {
  dns[name] = function (host) { return deny('DNS resolve', host) }
}
const fetch = global.fetch
global.fetch = function (url, options) { if (!allowed(typeof url === 'string' ? url : url.url || String(url))) return deny('node fetch', url); return fetch(url, options) }
shell.openExternal = async (url) => deny('shell.openExternal', url)
app.on('before-quit', () => report('before-quit'))
app.on('will-quit', () => report('will-quit'))
process.on('uncaughtException', (e) => { report('harness-failed', { error: e.stack || String(e) }); app.exit(91) })
process.on('unhandledRejection', (e) => { report('harness-failed', { error: e.stack || String(e) }); app.exit(92) })

// 产品原始打包 main；test-only main 只是封套，不改产品 build 源文件。
require('./' + require('./package.json').deskcodeTestOriginalMain)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, label, timeout = 60_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(100) }
  throw new Error('等待超时：' + label)
}
app.whenReady().then(async () => {
  report('main-started', { packaged: app.isPackaged, userData: app.getPath('userData') })
  assert.equal(app.isPackaged, true, '必须是真实打包形态')
  const win = await until(() => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()), '真实产品窗口')
  await until(() => !win.webContents.isLoadingMainFrame(), '渲染器加载完成')
  const evaluate = (script) => win.webContents.executeJavaScript(script, true)
  await until(() => evaluate('Boolean(window.api && document.querySelector(".vchip"))'), '真实 preload API 与产品版本按钮')
  if (app.getVersion() === '0.3.5') {
    const available = await evaluate('window.api.update.check()')
    assert.equal(available.status, 'available', JSON.stringify(available))
    assert.equal(available.canAutoInstall, true, '产品识别当前安装目录可更新')
    assert.equal(available.info.version, '0.3.6')
    report('release-available', { asset: available.info.assetName })
    const ready = await evaluate('window.api.update.download()')
    assert.equal(ready.status, 'ready', JSON.stringify(ready))
    assert.equal(fs.existsSync(path.join(app.getPath('userData'), 'updates', 'pending.json')), false, '用户确认前不可启动安装')
    report('download-ready')
    await sleep(1000)
    const waiting = await evaluate('window.api.update.state()')
    assert.equal(waiting.status, 'ready', '下载完成后必须等用户确认，不能自动退出/安装')
    assert.equal(fs.existsSync(path.join(app.getPath('userData'), 'updates', 'pending.json')), false)
    report('awaiting-user-confirmation')
    // 打开真实 UpdateDialog，然后点击真实 React 按钮；不直接调用 installUpdate。
    await evaluate(`document.querySelector('.vchip').click()`)
    await until(() => evaluate(`Boolean(document.querySelector('.vc-new'))`), '版本菜单新版本入口')
    await evaluate(`document.querySelector('.vc-new').click()`)
    await until(() => evaluate(`Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === '重启并更新')`), '真实重启确认按钮')
    report('confirm-clicked')
    await evaluate(`(() => { const b=Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '重启并更新'); if(!b || b.disabled) throw Error('确认按钮不可用'); b.click(); })()`)
    // 从此不得测试主动退出，必须由产品退出协调调用 app.quit，helper 唯一重启。
    setTimeout(() => { report('harness-failed', { error: '用户确认后 45 秒原应用未真正退出' }); app.exit(93) }, 45_000).unref()
  } else {
    assert.equal(app.getVersion(), '0.3.6')
    const state = await evaluate('window.api.update.state()')
    report('new-version-ready', { state })
    // 新版已经真实运行；测试收尾正常关闭窗口，触发真实退出保存用户数据。
    await sleep(800)
    report('test-cleanup-new-version')
    win.close()
  }
}).catch((e) => { report('harness-failed', { error: e.stack || String(e) }); app.exit(94) })
