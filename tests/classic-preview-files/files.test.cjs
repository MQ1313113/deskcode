'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { execFileSync } = require('node:child_process')
const repo = path.resolve(__dirname, '../..')
const compiled = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-preview-compiled-'))
let mainSource, sharedSource
try {
  const config = path.join(compiled, 'tsconfig.json')
  fs.writeFileSync(config, JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'Node16', moduleResolution: 'Node16', noCheck: true, skipLibCheck: true, esModuleInterop: true, types: ['node'], typeRoots: [path.join(repo, 'node_modules/@types')], rootDir: path.join(repo, 'src'), outDir: path.join(compiled, 'js'), paths: { '@shared/*': [path.join(repo, 'src/shared/*')] } }, files: [path.join(repo, 'src/main/files.ts')] }))
  execFileSync(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '-p', config], { cwd: repo })
  mainSource = fs.readFileSync(path.join(compiled, 'js/main/files.js'), 'utf8')
  sharedSource = fs.readFileSync(path.join(compiled, 'js/shared/files.js'), 'utf8')
} finally { fs.rmSync(compiled, { recursive: true, force: true }) }
function fixture(fn) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-preview-files-'))
  const root = path.join(temp, 'project'), outside = path.join(temp, 'other')
  fs.mkdirSync(root); fs.mkdirSync(outside)
  const write = (name, content = '<h1>Static document</h1>') => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file }
  const page = write('index.html')
  fs.writeFileSync(path.join(outside, 'document.html'), '<p>Separate document</p>')
  let handler, beforeRequest, created, privileges
  const electron = { app: { on(name, cb) { assert.equal(name, 'web-contents-created'); created = cb } }, protocol: { registerSchemesAsPrivileged(p) { privileges = p }, handle(name, cb) { assert.equal(name, 'dcfile'); handler = cb } }, session: { defaultSession: { webRequest: { onBeforeRequest(cb) { beforeRequest = cb } } } } }
  const shared = { exports: {} }
  vm.runInNewContext(sharedSource, { exports: shared.exports, require })
  const main = { exports: {} }
  const req = id => id === 'electron' ? electron : id === '@shared/files' ? shared.exports : id === './folders' ? { resolveFile: p => p } : require(id)
  vm.runInNewContext(mainSource, { exports: main.exports, require: req, Buffer, process, URL, Response, ReadableStream, TextDecoder, setTimeout, clearTimeout, console })
  const api = main.exports
  api.registerFileScheme(); api.installFileProtocol()
  const request = (url, options) => handler(new Request(url, options))
  const blocked = (url, resourceType, frame, referrer = '') => { let result; beforeRequest({ url, resourceType, frame, referrer }, r => { result = r.cancel }); return result }
  const navigation = event => { let callback; created({}, { on(name, cb) { assert.equal(name, 'will-frame-navigate'); callback = cb } }); let prevented = false; callback({ ...event, preventDefault() { prevented = true } }); return prevented }
  return Promise.resolve().then(() => fn({ root, outside, page, write, api, shared: shared.exports, request, blocked, navigation, privileges })).finally(() => fs.rmSync(temp, { recursive: true, force: true }))
}

test('随机独立 256-bit 能力 token；协议不绕过 CSP', () => fixture(async f => {
  const a = f.api.htmlPreviewUrl(f.page, f.root), b = f.api.htmlPreviewUrl(f.page, f.root)
  assert.match(new URL(a).hostname, /^h-[a-f0-9]{64}$/)
  assert.notEqual(a, b)
  assert.equal(f.privileges[0].privileges.bypassCSP, undefined)
  assert.equal(await (await f.request(a)).text(), '<h1>Static document</h1>')
}))

test('注册时同时拒绝词法越界和真实路径越界', () => fixture(async f => {
  assert.throws(() => f.api.htmlPreviewUrl(path.join(f.outside, 'document.html'), f.root))
  fs.symlinkSync(path.join(f.outside, 'document.html'), path.join(f.root, 'linked.html'))
  assert.throws(() => f.api.htmlPreviewUrl(path.join(f.root, 'linked.html'), f.root))
}))

test('正常根目录符号链接和根内文件符号链接可用', () => fixture(async f => {
  const alias = f.root + '-alias'; fs.symlinkSync(f.root, alias, 'dir')
  assert.equal((await f.request(f.api.htmlPreviewUrl(path.join(alias, 'index.html'), alias))).status, 200)
  fs.symlinkSync(f.page, path.join(f.root, 'same.html'))
  assert.equal((await f.request(f.api.htmlPreviewUrl(path.join(f.root, 'same.html'), f.root))).status, 200)
}))

test('目录 index 正常读取，index 符号链接越界拒绝', () => fixture(async f => {
  f.write('docs/index.html', '<p>Documentation</p>')
  const url = f.api.htmlPreviewUrl(f.page, f.root)
  assert.equal(await (await f.request(new URL('docs/', url).href)).text(), '<p>Documentation</p>')
  fs.unlinkSync(path.join(f.root, 'docs/index.html'))
  fs.symlinkSync(path.join(f.outside, 'document.html'), path.join(f.root, 'docs/index.html'))
  assert.equal((await f.request(new URL('docs/', url).href)).status, 403)
}))

test('注册后目录/文件符号链接改变必须拒绝', () => fixture(async f => {
  f.write('assets/image.png', 'image bytes')
  const url = f.api.htmlPreviewUrl(f.page, f.root)
  fs.renameSync(path.join(f.root, 'assets'), path.join(f.root, 'old-assets'))
  fs.symlinkSync(f.outside, path.join(f.root, 'assets'), 'dir')
  assert.equal((await f.request(new URL('assets/document.html', url).href)).status, 403)
  fs.unlinkSync(f.page); fs.symlinkSync(path.join(f.outside, 'document.html'), f.page)
  assert.equal((await f.request(url)).status, 403)
}))

test('根目录身份改变后旧 token 失效', () => fixture(async f => {
  const alias = f.root + '-alias'; fs.symlinkSync(f.root, alias, 'dir')
  const url = f.api.htmlPreviewUrl(path.join(alias, 'index.html'), alias)
  fs.unlinkSync(alias); fs.symlinkSync(f.outside, alias, 'dir')
  assert.equal((await f.request(url)).status, 403)
}))

test('未知能力、无效编码、越界路径和非读取方法拒绝', () => fixture(async f => {
  const url = f.api.htmlPreviewUrl(f.page, f.root), host = new URL(url).host
  for (const request of [`dcfile://unknown/index.html`, `dcfile://${host}/%ZZ`, `dcfile://${host}/..%2fother/document.html`, `dcfile://${host}/%00`]) assert.equal((await f.request(request)).status, 403)
  assert.equal((await f.request(url, { method: 'POST' })).status, 405)
}))

test('CSP 明确限制脚本、网络、嵌套页面、表单及资源根', () => fixture(async f => {
  const url = f.api.htmlPreviewUrl(f.page, f.root)
  const response = await f.request(url), csp = response.headers.get('content-security-policy')
  for (const rule of ["default-src 'none'", "script-src 'none'", "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", 'sandbox']) assert.ok(csp.includes(rule), rule)
  assert.ok(csp.includes('img-src dcfile://' + new URL(url).host))
  assert.ok(!csp.includes('dcfile://local'))
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
}))

test('请求层仅允许同能力根的图片、样式、字体及媒体', () => fixture(async f => {
  const url = f.api.htmlPreviewUrl(f.page, f.root), frame = { url, parent: null }
  for (const type of ['image', 'stylesheet', 'font', 'media']) assert.equal(f.blocked(new URL('asset.png', url).href, type, frame), false)
  for (const type of ['script', 'xhr', 'webSocket', 'subFrame', 'mainFrame', 'ping']) assert.equal(f.blocked(url, type, frame), true)
  for (const dest of ['https://example.invalid/picture.png', 'http://127.0.0.1:12345/page', f.shared.fileUrl(f.page), f.api.htmlPreviewUrl(f.page, f.root)]) assert.equal(f.blocked(dest, 'image', frame), true)
  assert.equal(f.blocked('https://example.invalid/page', 'image', { url: 'about:blank', parent: frame }), true)
  assert.equal(f.blocked('https://example.invalid/page', 'image', null, url), true)
  assert.equal(f.blocked('https://example.invalid/page', 'image', { url: 'file:///app/index.html', parent: null }), false)
}))

test('静态预览所有跨文档导航拒绝，可信应用导航不受影响', () => fixture(async f => {
  const url = f.api.htmlPreviewUrl(f.page, f.root)
  assert.equal(f.navigation({ frame: { url, parent: null } }), true)
  assert.equal(f.navigation({ frame: { url: 'about:blank', parent: null }, initiator: { url } }), true)
  assert.equal(f.navigation({ frame: { url: 'file:///app/index.html', parent: null } }), false)
}))

test('HTML 来源不能请求 local，正常本地图片/PDF/音视频及 Range/HEAD 保留', () => fixture(async f => {
  const html = f.api.htmlPreviewUrl(f.page, f.root)
  for (const [ext, mime] of [['png', 'image/png'], ['pdf', 'application/pdf'], ['mp3', 'audio/mpeg'], ['mp4', 'video/mp4']]) {
    const file = f.write('local.' + ext, '0123456789'), url = f.shared.fileUrl(file)
    const response = await f.request(url)
    assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), mime)
    assert.equal(await response.text(), '0123456789')
    const range = await f.request(url, { headers: { range: 'bytes=2-4' } })
    assert.equal(range.status, 206); assert.equal(await range.text(), '234')
    const head = await f.request(url, { method: 'HEAD' })
    assert.equal(head.status, 200); assert.equal(await head.text(), '')
    assert.equal((await f.request(url, { headers: { referer: html } })).status, 403)
  }
  fs.symlinkSync(f.page, path.join(f.root, 'local-link.html'))
  assert.equal((await f.request(f.shared.fileUrl(path.join(f.root, 'local-link.html')))).status, 200)
}))

test('文本及 Markdown 文档预览仍可读取', () => fixture(async f => {
  const text = await f.api.readPreview(f.write('notes.md', '# Local notes'))
  assert.equal(text.type, 'text'); assert.equal(text.text, '# Local notes')
}))

test('HTML iframe 无脚本/同源/弹窗权限，文案说明静态及用户点击服务', () => {
  const source = fs.readFileSync(path.join(repo, 'src/renderer/src/components/Preview.tsx'), 'utf8')
  assert.ok(source.includes('sandbox="" referrerPolicy="no-referrer"'))
  assert.ok(!source.includes('allow-scripts'))
  assert.ok(source.includes('静态预览：禁用脚本、外网与页面交互'))
  assert.ok(source.includes('由你点击打开'))
})
