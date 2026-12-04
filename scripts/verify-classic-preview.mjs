#!/usr/bin/env node
// 只读最终安装器；不运行安装，不读取真实账号或用户目录，不发模型请求。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFrozen, contentState } from './classic-build-state.mjs'
import { appTree, verifyDmg } from './verify-classic-dmg.mjs'
import { APP_ID, identity, PRODUCT, VERSION } from './classic-packaging-tools.mjs'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), req = createRequire(join(root, 'package.json'))
const { listPackage, extractFile } = req('@electron/asar')
const { parse } = req('@babel/parser')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'))), lock = JSON.parse(readFileSync(join(root, 'package-lock.json')))
identity(pkg)
const args = process.argv.slice(2)
assert(args.every(a => ['--only=mac', '--only=win'].includes(a) || a.startsWith('--out=')), '仅支持 --only=mac|win 和 --out=目录')
assert(args.filter(a => a.startsWith('--only=')).length <= 1 && args.filter(a => a.startsWith('--out=')).length <= 1, '参数重复')
const only = args.find(a => a.startsWith('--only='))?.slice(7)
const out = resolve(args.find(a => a.startsWith('--out='))?.slice(6) || join(root, 'release/classic-preview', VERSION))
const stem = `${PRODUCT}-${VERSION}`, dmg = `${stem}-mac-arm64.dmg`, win = `${stem}-win-x64-setup.exe`
const selected = only === 'mac' ? [dmg] : only === 'win' ? [win] : [dmg, win]
const work = mkdtempSync(join(tmpdir(), 'deskcode-classic-verify-'))
const run = (bin, argv, cwd = work) => execFileSync(bin, argv, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const digest = async file => { const h = createHash('sha256'); for await (const b of createReadStream(file)) h.update(b); return h.digest('hex') }
const forbidden = /(?:@anthropic-ai(?:\/|$)|@modelcontextprotocol(?:\/|$)|claude-agent-sdk|@openai\/|@ai-sdk\/|@google\/(?:genai|generative-ai)|@langchain\/|(?:^|\/)(?:openai|anthropic|ollama|langchain|zod|@lydell|@xterm)(?:\/|$))/i
const cli = /(?:^|\/)(?:claude(?:\.exe|\.cmd|\.bat|\.js|\.cjs)?|claude-code|codex(?:\.exe|\.cmd|\.js)?)$/i
const report = { schema: 1, version: VERSION, product: PRODUCT, appId: APP_ID, bundleVersion: '402.1', directory: out, status: 'PASS', published: false, artifacts: [], checks: [], limitations: ['本报告证明最终安装器的静态字节、完整签名 app 树、架构、权限与独立安装身份，不代替跨平台 GUI 运行验收。', 'Linux HFS+/NSIS 解包不是实际 Mac 挂载、Gatekeeper、Windows 安装或运行测试。', 'Mac 为 ad-hoc 签名，不是 Developer ID 签名/公证；Windows 安装器无商业代码签名。'] }
const provenance = JSON.parse(readFileSync(join(out, 'build-provenance.json'), 'utf8'))
function noBundled(name) { assert(!forbidden.test(name) && !cli.test(name), `存在 SDK、旧终端依赖或内置 CLI：${name}`) }
function walk(abs, callback, prefix = '') {
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const name = prefix + entry.name, file = join(abs, entry.name)
    callback(name, file, lstatSync(file))
    if (entry.isDirectory()) walk(file, callback, name + '/')
  }
}
function auditImports(code, label) {
  const ast = parse(code, { sourceType: 'unambiguous', createImportExpressions: true })
  function visit(n) {
    if (!n || typeof n !== 'object') return
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(n.type) && n.source?.value) noBundled(n.source.value)
    if (n.type === 'CallExpression' && n.callee?.name === 'require' && typeof n.arguments?.[0]?.value === 'string') noBundled(n.arguments[0].value)
    for (const [key, value] of Object.entries(n)) {
      if (['comments', 'loc', 'extra'].includes(key)) continue
      if (Array.isArray(value)) value.forEach(visit)
      else if (value && typeof value === 'object') visit(value)
    }
  }
  try { visit(ast) } catch (e) { throw new Error(`${label}: ${e.message}`) }
}
function audit(resources, target, artifact) {
  const asar = join(resources, 'app.asar'), entries = listPackage(asar).map(n => n.replace(/^[/\\]/, ''))
  assert.equal(new Set(entries).size, entries.length, 'ASAR 路径重复')
  entries.forEach(noBundled)
  walk(resources, noBundled)
  const manifest = JSON.parse(extractFile(asar, 'package.json'))
  assert.equal(manifest.name, 'deskcode-classic-preview')
  assert.equal(manifest.version, VERSION)
  assert.deepEqual(manifest.dependencies || {}, pkg.dependencies)
  const manifests = []
  for (const name of entries.filter(n => /(?:^|\/)package\.json$/.test(n))) {
    const dep = JSON.parse(extractFile(asar, name)); noBundled(dep.name || '')
    for (const n of Object.keys(dep.dependencies || {})) noBundled(n)
    if (/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(name)) {
      const installedPath = name.slice(0, -'/package.json'.length)
      // builder 会将 mammoth/node_modules/argparse@1 提升到 ASAR 根层；
      // 不能误用源码根层 argparse@2（dev）来判断实际生产模块。
      const locked = Object.entries(lock.packages).find(([path, item]) => !item.dev && path.split('node_modules/').pop() === dep.name && item.version === dep.version)
      assert(locked, `最终 ASAR 混入未锁定或开发依赖：${name} (${dep.name}@${dep.version})`)
      manifests.push({ name: dep.name, version: dep.version, lockPath: locked[0], archivePath: installedPath })
    }
  }
  assert(!entries.some(n => /\.(?:node|exe|dll|dylib)$/i.test(n)), '纯 JS 运行依赖不应含绑定二进制或 CLI')
  const built = entries.filter(n => n.startsWith('out/') && !entries.some(other => other.startsWith(n + '/')))
  assert.deepEqual(built.sort(), Object.keys(provenance.outputs).sort(), '最终归档 out 文件集合不同')
  for (const name of built) {
    const bytes = extractFile(asar, name)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), provenance.outputs[name].sha256, `最终安装器 out 指纹不同：${name}`)
    assert.deepEqual(bytes, readFileSync(join(root, name)), `最终安装器 out 字节不同：${name}`)
    if (/\.(?:js|cjs|mjs)$/.test(name)) auditImports(bytes.toString(), name)
  }
  const main = extractFile(asar, 'out/main/index.js').toString()
  assert(main.includes(PRODUCT) && main.includes(APP_ID), '编译主程序未固定独立应用/数据身份')
  assert(!entries.some(n => /(?:^|\/)(?:latest.*\.ya?ml|app-update\.yml)$/.test(n)), '禁止稳定版自动更新 feed')
  report.checks.push({ artifact, target, outFilesByteIdentical: built.length, noSdkZodBundledCliOrNativeBinding: 'PASS', runtimeDependencyManifests: manifests })
}
function auditWin() {
  const wd = join(work, 'win'); mkdirSync(wd)
  const nsis = JSON.parse(run('python3', [join(root, 'scripts/verify-classic-nsis.py'), join(out, win)]))
  run('7z', ['e', '-y', `-o${wd}`, join(out, win), '$PLUGINSDIR/app-64.7z'])
  assert(existsSync(join(wd, 'app-64.7z')), '未从最终 NSIS 提取 x64 负载')
  run('7z', ['x', '-y', `-o${wd}`, join(wd, 'app-64.7z')])
  const exe = join(wd, `${PRODUCT}.exe`)
  assert(existsSync(exe) && !existsSync(join(wd, 'DeskCode.exe')) && !existsSync(join(wd, 'DeskCodePreview.exe')), 'Windows 产品文件名隔离失败')
  const bytes = readFileSync(exe), offset = bytes.readUInt32LE(0x3c)
  assert.equal(bytes.toString('ascii', offset, offset + 4), 'PE\0\0')
  assert.equal(bytes.readUInt16LE(offset + 4), 0x8664, 'Windows EXE 非 x64')
  const unicode = bytes.toString('utf16le')
  assert(unicode.includes(PRODUCT), 'PE 产品版本资源仍为 Electron/旧产品')
  audit(join(wd, 'resources'), 'win32-x64', win)
  report.checks.push({ artifact: win, pe: 'x64', productResource: PRODUCT, installerScriptIdentity: nsis })
  rmSync(wd, { recursive: true, force: true })
}
try {
  assertFrozen(root, contentState(provenance))
  for (const name of Object.keys(lock.packages)) noBundled(name)
  assert.equal(readFileSync(join(out, 'SHA256SUMS'), 'utf8'), readFileSync(join(out, 'SHA256SUMS.txt'), 'utf8'))
  const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8').trim().split('\n').map(line => line.trim().split(/\s+/))
  assert(sums.every(s => s.length === 2 && /^[a-f0-9]{64}$/.test(s[0])), 'SHA256SUMS 格式错误')
  assert.deepEqual(sums.map(s => s[1]).sort(), selected.slice().sort(), '交付含旧版本或非预期产物')
  for (const name of selected) {
    const sha256 = await digest(join(out, name))
    assert.equal(sha256, sums.find(s => s[1] === name)[0], `最终安装器摘要不符：${name}`)
    report.artifacts.push({ name, sha256, bytes: statSync(join(out, name)).size })
  }
  if (selected.includes(dmg)) {
    const signed = JSON.parse(readFileSync(join(out, 'signed-app-tree.json'), 'utf8'))
    const original = join(root, 'release/classic-preview', VERSION, `mac/mac-arm64/${PRODUCT}.app`)
    if (existsSync(original)) assert.deepEqual(appTree(original), signed, '已签名 app 基线改变')
    report.checks.push({ artifact: dmg, dmg: verifyDmg({ image: join(out, dmg), expectedTree: signed, inspect: resources => {
      const app = resolve(resources, '../..'), info = readFileSync(join(app, 'Contents/Info.plist'), 'utf8')
      assert(info.includes(`<string>${APP_ID}</string>`) && info.includes('<string>402.1</string>') && info.includes('<string>0.4.2</string>'), 'Mac bundle 身份/构建号错误')
      run(process.execPath, [join(root, 'scripts/verify-classic-mac-signatures.mjs'), app])
      audit(resources, 'darwin-arm64', dmg)
    } }) })
  }
  if (selected.includes(win)) auditWin()
  assertFrozen(root, contentState(provenance))
  writeFileSync(join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log('PASS：最终 DMG/NSIS 真实解包，完整 out 字节、签名树、权限、架构、无 SDK/zod/内置 CLI、独立安装身份全部通过。未发布。')
} catch (error) {
  report.status = 'FAIL'; report.error = String(error.stack || error)
  if (existsSync(out)) writeFileSync(join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
  throw error
} finally { rmSync(work, { recursive: true, force: true }) }
