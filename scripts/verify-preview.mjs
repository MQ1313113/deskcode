#!/usr/bin/env node
// Read final installers, not builder staging. No real login/model calls or publish.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFrozen, contentState } from './preview-build-state.mjs'
import { appTree, verifyDmg } from './verify-preview-dmg.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), req = createRequire(join(root, 'package.json'))
const { listPackage, extractFile } = req('@electron/asar'), { verifyPackage } = req('./build/pty-native.cjs'), { parse } = req('@babel/parser')
const pkg = JSON.parse(readFileSync(join(root, 'package.json')))
const args = process.argv.slice(2)
assert(args.every(a => ['--only=mac', '--only=win', '--check-source'].includes(a) || a.startsWith('--out=')), '仅支持 --only=mac|win、--out=目录和 --check-source')
assert(args.filter(a => a.startsWith('--only=')).length <= 1 && args.filter(a => a.startsWith('--out=')).length <= 1, '选项不能重复')
const only = args.find(a => a.startsWith('--only='))?.slice(7)
const out = resolve(args.find(a => a.startsWith('--out='))?.slice(6) || join(root, 'release/preview', pkg.version))
const stem = `DeskCodePreview-${pkg.version}`, dmg = `${stem}-mac-arm64.dmg`, mac = `${stem}-mac-arm64.pkg`, win = `${stem}-win-x64-setup.exe`
const selected = only === 'mac' ? [dmg, mac] : only === 'win' ? [win] : [dmg, mac, win]
const work = mkdtempSync(join(tmpdir(), 'deskcode-verify-preview-'))
const run = (cmd, argv, cwd = work) => execFileSync(cmd, argv, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
const digest = async path => { const h = createHash('sha256'); for await (const b of createReadStream(path)) h.update(b); return h.digest('hex') }
// Names/dependency/imports are forbidden, not mere vocabulary. Local CLI discovery,
// inherited routing env names, auth status/login argv and a fixed browser login-page
// reference are permitted; none is a bundled official CLI or built-in HTTP client.
const sdk = /(?:@anthropic-ai\/|@modelcontextprotocol\/sdk|claude-agent-sdk|@openai\/|@ai-sdk\/|@google\/(?:genai|generative-ai)|(?:^|\/)(?:openai|anthropic|ollama|langchain)(?:\/|$)|@langchain\/)/i
const bundledCli = /(?:^|\/)(?:claude(?:\.exe|\.cmd|\.bat)?|claude-code|codex(?:\.exe|\.cmd)?)$/i
const endpoint = /(?:api\.anthropic\.com|api\.openai\.com|console\.anthropic\.com|platform\.claude\.com|claude\.ai\/oauth|anthropic\.com\/oauth|\/v1\/(?:messages|chat\/completions|responses)|oauth\/token)/i
const oldUi = /(?:我已检查|确认检查完成|检查完成后再显式发送|首次发送只启动工具|草稿不会自动发送|先在真实原生界面检查|请先确认.*(?:输入|登录).*状态)/
const channels = ['detect', 'quick-task', 'submit', 'decide', 'login', 'cancel-login', 'attention', 'settings', 'configure', 'select', 'state', 'start', 'send', 'search'].map(n => `desk:chat:${n}`)
const uiMarkers = ['chat-pane', 'chat-input', 'chat-send', 'approval-card', 'approval-deny', 'approval-allow', 'login-card', 'login-action', 'login-cancel', 'chat-retry', 'home-quick-input', 'home-quick-send', 'adapter-detection', 'adapter-redetect', 'task-attention', 'attention-list']
channels.push('desk:pickDirectoryImport', 'desk:confirmDirectoryImport', 'desk:cancelDirectoryImport')
uiMarkers.push('import-open', 'import-dialog', 'import-picker', 'import-row', 'import-check', 'import-kind', 'import-confirm', 'import-cancel', 'import-result')
const report = { schema: 1, version: pkg.version, bundleVersion: pkg.build.mac.bundleVersion, directory: out, status: 'PASS', published: false, artifacts: [], checks: [], limitations: ['Static product/IPC/UI contract and final-archive proof; GUI behavior requires separate isolated Electron acceptance.', 'Linux decoded HFS+/CPIO/NSIS checks are not a real macOS mount/launch, Gatekeeper or Windows install/runtime test.', 'Ad-hoc signing is not Developer ID notarization.'] }
function walk(path, fn, prefix = '') {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const name = prefix + entry.name, abs = join(path, entry.name)
    fn(name, abs, lstatSync(abs))
    if (entry.isDirectory()) walk(abs, fn, name + '/')
  }
}
function noBundled(name) {
  assert(!sdk.test(name) && !bundledCli.test(name), `包内存在 SDK/官方命令：${name}`)
}
function scanCode(code, label, { chat = false } = {}) {
  const ast = parse(code, { sourceType: 'unambiguous', plugins: label.endsWith('.ts') ? ['typescript'] : [], createImportExpressions: true })
  const networkModules = /^(?:node:)?(?:https?|http2|net|tls|undici|axios|got|node-fetch|ws)$/
  const networkCalls = new Set(['fetch', 'request', 'get', 'post', 'connect', 'createConnection', 'createServer', 'listen', 'WebSocket', 'XMLHttpRequest', 'sendBeacon'])
  const visit = (node, parent) => {
    if (!node || typeof node !== 'object') return
    const literal = node.type === 'StringLiteral' ? node.value : node.type === 'TemplateElement' ? node.value.cooked || node.value.raw : ''
    if (endpoint.test(literal)) {
      // Classifying inherited routing is not accessing a model endpoint. The
      // sole exception is an exact official origin compared to URL.origin;
      // it cannot become a request URL, default base URL, auth client or fetch.
      const other = parent?.type === 'BinaryExpression' && parent.left === node ? parent.right : parent?.left
      const compareOnly = literal === 'https://api.anthropic.com' && parent?.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(parent.operator) && other?.type === 'MemberExpression' && other.property?.name === 'origin' && !other.computed
      assert(compareOnly, `发现模型/认证端点用途：${label}`)
    }
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ImportExpression') {
      const spec = node.source?.value
      if (spec) { assert(!sdk.test(spec), `SDK import：${label}`); if (chat) assert(!networkModules.test(spec), `聊天模块导入网络实现：${label}`) }
    }
    if (node.type === 'CallExpression' || node.type === 'NewExpression' || node.type === 'OptionalCallExpression') {
      const expr = node.callee
      const member = expr.type === 'MemberExpression' || expr.type === 'OptionalMemberExpression'
      const name = member ? (expr.computed ? expr.property.value : expr.property.name) : expr.type === 'Identifier' ? expr.name : ''
      if (name === 'require') {
        const spec = node.arguments?.[0]?.value
        if (typeof spec === 'string') { assert(!sdk.test(spec), `SDK require：${label}`); if (chat) assert(!networkModules.test(spec), `聊天模块 require 网络实现：${label}`) }
      }
      if (chat) {
        // Map.get and Set.get are not network; all actual request primitives are
        // rejected except generic .get, which is checked for known network receivers.
        if (networkCalls.has(name) && name !== 'get') assert.fail(`聊天模块含网络调用 ${name}：${label}`)
        if (name === 'get' && /\b(?:https?|net|axios|client)\s*\./i.test(code.slice(expr.start, expr.end))) assert.fail(`聊天模块含网络 get：${label}`)
        if (/^(?:readFile|readFileSync|open|openSync|read|readSync)$/.test(name)) {
          const arg = node.arguments?.[0], first = arg ? code.slice(arg.start, arg.end) : ''
          assert(!/(?:\.credentials|keychain|login\.keychain|\.claude\/|\.claude\.json|credentials\.json|oauth.*token)/i.test(first), `读取原生认证凭据：${label}`)
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (['comments', 'leadingComments', 'innerComments', 'trailingComments', 'loc', 'extra', 'tokens'].includes(key)) continue
      if (Array.isArray(value)) value.forEach(child => visit(child, node))
      else if (value && typeof value === 'object') visit(value, node)
    }
  }
  visit(ast)
}
function sourceChatAudit() {
  const names = readdirSync(join(root, 'src/main')).filter(n => /^(?:claude|chat).*\.ts$/.test(n))
  assert(names.some(n => n === 'claudeDiscovery.ts') && names.some(n => n === 'claudeAdapter.ts'), '缺少自动探测/流式协议适配实现')
  for (const name of names) {
    const source = readFileSync(join(root, 'src/main', name), 'utf8')
    scanCode(source, name, { chat: true })
  }
  report.checks.push({ chatSourceNetworkAndCredentials: 'PASS', modules: names, scope: 'Frozen source modules: no network import/request primitives, SDK imports or private credential-file reads. CLI spawn is allowed.' })
}
if (args.includes('--check-source')) {
  try {
    assert.equal(args.length, 1, '--check-source 不可与产物选项混用')
    sourceChatAudit()
    const renderer = ['App.tsx', 'ChatPane.tsx', 'DirectoryImportDialog.tsx'].map(n => readFileSync(join(root, 'src/renderer/src', n), 'utf8')).join('\n')
    for (const marker of uiMarkers) assert(renderer.includes(marker), `UI 缺少新交互：${marker}`)
    assert(!oldUi.test(renderer), 'GUI 源码仍有旧式先确认再发送文案')
    console.log('PASS：聊天源码无网络模型/认证实现、SDK 导入或原生凭据读取；新 UI 静态标记齐全且无旧式发送确认文案。尚非成品验证。')
  } finally { rmSync(work, { recursive: true, force: true }) }
  process.exit(0)
}
function audit(resources, target, artifact) {
  const asar = join(resources, 'app.asar'), entries = listPackage(asar).map(n => n.replace(/^[/\\]/, ''))
  assert.equal(new Set(entries).size, entries.length, '重复 ASAR 路径')
  entries.forEach(noBundled)
  walk(resources, noBundled)
  const manifest = JSON.parse(extractFile(asar, 'package.json'))
  assert.equal(manifest.name, 'deskcode-preview'); assert.equal(manifest.version, pkg.version)
  assert.deepEqual(manifest.dependencies || {}, pkg.dependencies || {}, '最终运行依赖发生变化')
  assert(!sdk.test(JSON.stringify(manifest.dependencies)))
  for (const name of entries.filter(n => /(?:^|\/)package\.json$/.test(n))) {
    const dependency = JSON.parse(extractFile(asar, name))
    assert(!sdk.test(dependency.name || '') && !sdk.test(JSON.stringify(dependency.dependencies || {})), `依赖清单含模型 SDK/官方命令：${name}`)
  }
  // Exact entire out file set (all assets, not just JS/CSS), then byte-for-byte.
  const built = entries.filter(n => n.startsWith('out/') && !entries.some(other => other.startsWith(n + '/')))
  assert.deepEqual(built.sort(), Object.keys(provenance.outputs).sort(), '归档 out 文件集合与构建不同')
  for (const name of built) assert.deepEqual(extractFile(asar, name), readFileSync(join(root, name)), `最终安装器 out 字节不同：${name}`)
  for (const name of entries.filter(n => /\.(?:js|cjs|mjs)$/.test(n) && !n.includes('/node_modules/'))) scanCode(extractFile(asar, name).toString('utf8'), name)
  const main = extractFile(asar, 'out/main/index.js').toString('utf8'), preload = extractFile(asar, 'out/preload/index.js').toString('utf8')
  for (const channel of channels) { assert(main.includes(channel), `main 缺少 IPC：${channel}`); assert(preload.includes(channel), `preload 缺少 IPC：${channel}`) }
  assert(main.includes('DeskCodePreview') && main.includes('com.deskcode.preview'), '缺少独立预览数据/平台身份')
  assert(main.includes('--version') && main.includes('Claude Code') && main.includes('stream-json') && main.includes('control_response'), '缺少自动探测/流式对话/授权协议')
  const renderer = built.filter(n => n.startsWith('out/renderer/') && n.endsWith('.js')).map(n => extractFile(asar, n).toString()).join('\n')
  for (const marker of uiMarkers) assert(renderer.includes(marker), `UI 缺少新交互：${marker}`)
  assert(renderer.includes('quickTask') && renderer.includes('.submit(') && renderer.includes('.detect(') && renderer.includes('.attention('), 'UI 未接入自动一键任务、发送、探测或后台强提醒')
  assert(!oldUi.test(renderer), 'GUI 中仍有旧式先确认再发送的文案')
  assert(!renderer.includes('check-confirm') && !renderer.includes('chat-checked'), 'GUI 中仍有旧式检查确认控件')
  const native = join(resources, 'node_modules/@lydell/node-pty-' + target)
  if (target === 'darwin-arm64') {
    assert(statSync(join(native, 'prebuilds/darwin-arm64/spawn-helper')).mode & 0o111)
    const executable = readFileSync(join(resources, '../MacOS/DeskCodePreview'))
    assert.equal(executable.readUInt32LE(0), 0xfeedfacf, 'Mac 主程序不是 64 位 Mach-O')
    assert.equal(executable.readUInt32LE(4), 0x0100000c, 'Mac 主程序不是 arm64')
  }
  verifyPackage(native, target)
  report.checks.push({ artifact, target, outFilesByteIdentical: built.length, ipcChannels: channels.length, uiContract: 'PASS', noSdkOrBundledOfficialCli: 'PASS', nativePty: 'PASS' })
}
function auditMac() {
  const md = join(work, 'mac'); mkdirSync(md)
  // Mandatory permissions gate checks actual final XAR/CPIO+BOM, never staging.
  const permission = JSON.parse(run('python3', [join(root, 'scripts/verify-mac-pkg-permissions.py'), join(out, mac), '--app', 'DeskCodePreview.app', '--lsbom', process.platform === 'darwin' ? '/usr/bin/lsbom' : join(root, '.cache/bomutils-0.2/build/bin/lsbom'), '--json']))
  assert.equal(permission.status, 'PASS'); report.checks.push({ artifact: mac, permissions: permission })
  run('bsdtar', ['-xf', join(out, mac)], md)
  const info = readFileSync(join(md, 'DeskCode.pkg/PackageInfo'), 'utf8')
  assert(info.includes('com.deskcode.preview.pkg') && info.includes('./DeskCodePreview.app') && !info.includes('com.deskcode.app'))
  assert(info.includes(`version="${pkg.build.mac.bundleVersion}"`) && info.includes(`CFBundleVersion="${pkg.build.mac.bundleVersion}"`) && info.includes('overwrite-permissions="true"'))
  const sc = join(md, 'scripts'); mkdirSync(sc); run('bsdtar', ['-xf', join(md, 'DeskCode.pkg/Scripts')], sc)
  const shell = ['preinstall', 'postinstall'].map(s => readFileSync(join(sc, s), 'utf8')).join('\n')
  assert(!/com\.deskcode\.app|\/DeskCode\.app|pkill|rm -rf/.test(shell)); assert(shell.includes('/Applications/DeskCodePreview.app'))
  run('bsdtar', ['-xf', join(md, 'DeskCode.pkg/Payload')], md)
  const app = join(md, 'DeskCodePreview.app'), contents = join(app, 'Contents')
  assert(existsSync(join(contents, '_CodeSignature/CodeResources')) && !existsSync(join(md, 'DeskCode.app')))
  const plist = readFileSync(join(contents, 'Info.plist'), 'utf8')
  assert(plist.includes('<string>com.deskcode.preview</string>') && plist.includes(`<string>${pkg.build.mac.bundleVersion}</string>`))
  assert.deepEqual(appTree(app), signedTree, 'PKG app 字节/文件树/模式/链接与签名应用不一致')
  audit(join(contents, 'Resources'), 'darwin-arm64', mac)
  rmSync(md, { recursive: true, force: true })
}
function auditWin() {
  const wd = join(work, 'win'); mkdirSync(wd)
  run('7z', ['e', '-y', `-o${wd}`, join(out, win), '$PLUGINSDIR/app-64.7z'])
  run('7z', ['x', '-y', `-o${wd}`, join(wd, 'app-64.7z')])
  assert(existsSync(join(wd, 'DeskCodePreview.exe')) && !existsSync(join(wd, 'DeskCode.exe')))
  const executable = readFileSync(join(wd, 'DeskCodePreview.exe')), offset = executable.readUInt32LE(0x3c)
  assert.equal(executable.toString('ascii', offset, offset + 4), 'PE\0\0'); assert.equal(executable.readUInt16LE(offset + 4), 0x8664, 'EXE 不是 x64')
  audit(join(wd, 'resources'), 'win32-x64', win)
  rmSync(wd, { recursive: true, force: true })
}
let provenance, signedTree
try {
  assert.equal(pkg.version, '0.4.1-preview.5'); assert.equal(pkg.build.mac.bundleVersion, '401.5')
  assert.equal(pkg.build.appId, 'com.deskcode.preview'); assert.equal(pkg.build.nsis.guid, 'ad7f3dad-3ce5-4621-91ab-0be12fbce2e6'); assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false)
  provenance = JSON.parse(readFileSync(join(out, 'build-provenance.json'), 'utf8'))
  assertFrozen(root, contentState(provenance))
  sourceChatAudit()
  const sums = readFileSync(join(out, 'SHA256SUMS.txt'), 'utf8').trim().split('\n').map(l => l.trim().split(/\s+/))
  assert(sums.every(s => s.length === 2 && /^[a-f0-9]{64}$/.test(s[0]) && [dmg, mac, win].includes(s[1])), '摘要清单含旧版本/非预期产物')
  assert.deepEqual(sums.map(s => s[1]).sort(), selected.slice().sort(), '摘要清单与交付目标不一致')
  for (const name of selected) {
    const rows = sums.filter(s => s[1] === name); assert.equal(rows.length, 1)
    const sha256 = await digest(join(out, name)); assert.equal(sha256, rows[0][0], `最终产物 SHA256：${name}`)
    report.artifacts.push({ name, sha256, bytes: statSync(join(out, name)).size })
  }
  if (selected.includes(dmg)) {
    signedTree = JSON.parse(readFileSync(join(out, 'signed-app-tree.json'), 'utf8'))
    const originalApp = join(root, 'release/preview', pkg.version, 'mac/mac-arm64/DeskCodePreview.app')
    if (existsSync(originalApp)) assert.deepEqual(appTree(originalApp), signedTree, '签名应用基线发生变化')
    report.checks.push({ artifact: dmg, dmg: verifyDmg({ image: join(out, dmg), expectedTree: signedTree, inspect: resources => audit(resources, 'darwin-arm64', dmg) }) })
    auditMac()
  }
  if (selected.includes(win)) auditWin()
  assertFrozen(root, contentState(provenance))
  writeFileSync(join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log('PASS：最终归档、完整 out 字节、SDK/官方命令排除、新 IPC/UI 静态合约、权限/链接/架构和预览独立身份全部通过；未发布。')
} catch (error) {
  report.status = 'FAIL'; report.error = String(error?.stack || error)
  if (existsSync(out)) writeFileSync(join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
  throw error
} finally { rmSync(work, { recursive: true, force: true }) }
