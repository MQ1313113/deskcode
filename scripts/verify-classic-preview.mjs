#!/usr/bin/env node
// 只读最终附件并解包到自己的临时目录；不安装、不读账号、不发模型请求。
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
import { compareWindowsPayloads } from './stable-win-payload.mjs'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), req = createRequire(join(root, 'package.json'))
const { listPackage, extractFile } = req('@electron/asar'), { parse } = req('@babel/parser'), ResEdit = req('resedit')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'))), lock = JSON.parse(readFileSync(join(root, 'package-lock.json')))
identity(pkg)
const args = process.argv.slice(2)
assert(args.every(a => ['--only=mac', '--only=win'].includes(a) || a.startsWith('--out=')), '仅支持 --only=mac|win 和 --out=目录')
assert(args.filter(a => a.startsWith('--only=')).length <= 1 && args.filter(a => a.startsWith('--out=')).length <= 1, '参数重复')
const only = args.find(a => a.startsWith('--only='))?.slice(7)
const out = resolve(args.find(a => a.startsWith('--out='))?.slice(6) || join(root, 'release/stable', VERSION))
const stem = `${PRODUCT}-${VERSION}`, dmg = `${stem}-mac-arm64.dmg`, maczip = `${stem}-mac-arm64.zip`, win = `${stem}-win-x64-setup.exe`, winzip = `${stem}-win-x64.zip`
const selected = only === 'mac' ? [dmg, maczip] : only === 'win' ? [win, winzip] : [dmg, maczip, win, winzip]
const work = mkdtempSync(join(tmpdir(), 'deskcode-042-verify-'))
const run = (bin, argv, cwd = work) => execFileSync(bin, argv, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const digest = async file => { const h = createHash('sha256'); for await (const b of createReadStream(file)) h.update(b); return h.digest('hex') }
const sha = b => createHash('sha256').update(b).digest('hex')
const forbidden = /(?:@anthropic-ai(?:\/|$)|@modelcontextprotocol(?:\/|$)|claude-agent-sdk|@openai\/|@ai-sdk\/|@google\/(?:genai|generative-ai)|@langchain\/|(?:^|\/)(?:openai|anthropic|ollama|langchain|zod|@lydell|@xterm)(?:\/|$))/i
const cli = /(?:^|\/)(?:claude(?:\.exe|\.cmd|\.bat|\.js|\.cjs)?|claude-code|codex(?:\.exe|\.cmd|\.js)?)$/i
const report = { schema: 2, version: VERSION, product: PRODUCT, appId: APP_ID, bundleVersion: VERSION, directory: out, status: 'PASS', published: false, artifacts: [], checks: [], limitations: ['本报告证明最终附件的静态字节、签名、架构、权限、正式身份与旧 helper 合同，不代替跨平台原生 GUI 运行验收。', 'Linux HFS+/NSIS/ZIP 解包不是实际 Mac 挂载、Gatekeeper、Windows 安装或运行测试。', 'Mac 为 ad-hoc 签名，不是 Developer ID 签名/公证；Windows 安装器无商业代码签名。'] }
const provenance = JSON.parse(readFileSync(join(out, 'build-provenance.json')))
let sharedAsar, portableTree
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
  assert.equal(new Set(entries).size, entries.length, 'ASAR 路径重复'); entries.forEach(noBundled); walk(resources, noBundled)
  const manifest = JSON.parse(extractFile(asar, 'package.json'))
  assert.equal(manifest.name, 'deskcode'); assert.equal(manifest.version, VERSION)
  assert.deepEqual(manifest.dependencies || {}, pkg.dependencies)
  const manifests = []
  for (const name of entries.filter(n => /(?:^|\/)package\.json$/.test(n))) {
    const dep = JSON.parse(extractFile(asar, name)); noBundled(dep.name || '')
    for (const n of Object.keys(dep.dependencies || {})) noBundled(n)
    if (/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(name)) {
      const locked = Object.entries(lock.packages).find(([path, item]) => !item.dev && path.split('node_modules/').pop() === dep.name && item.version === dep.version)
      assert(locked, `最终 ASAR 混入未锁定或开发依赖：${name} (${dep.name}@${dep.version})`)
      manifests.push({ name: dep.name, version: dep.version, lockPath: locked[0], archivePath: name.slice(0, -'/package.json'.length) })
    }
  }
  assert(!entries.some(n => /\.(?:node|exe|dll|dylib)$/i.test(n)), '纯 JS 运行依赖不应含绑定二进制或 CLI')
  const built = entries.filter(n => n.startsWith('out/') && !entries.some(other => other.startsWith(n + '/')))
  assert.deepEqual(built.sort(), Object.keys(provenance.outputs).sort(), '最终归档 out 文件集合不同')
  for (const name of built) {
    const bytes = extractFile(asar, name)
    assert.equal(sha(bytes), provenance.outputs[name].sha256, `最终归档 out 指纹不同：${name}`)
    assert.deepEqual(bytes, readFileSync(join(root, name)), `最终归档 out 字节不同：${name}`)
    if (/\.(?:js|cjs|mjs)$/.test(name)) auditImports(bytes.toString(), name)
  }
  const main = extractFile(asar, 'out/main/index.js').toString()
  assert(main.includes(PRODUCT) && main.includes(APP_ID), '编译主程序未固定正式应用/数据身份')
  const identities = []
  function identityCalls(n) {
    if (!n || typeof n !== 'object') return
    if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && ['setName', 'setAppUserModelId'].includes(n.callee.property?.name)) {
      const expected = n.callee.property.name === 'setName' ? PRODUCT : APP_ID
      assert.equal(n.arguments[0]?.value, expected, '实际应用身份调用未使用正式产品')
      identities.push(n.callee.property.name)
    }
    for (const [key, value] of Object.entries(n)) {
      if (['comments', 'loc', 'extra'].includes(key)) continue
      if (Array.isArray(value)) value.forEach(identityCalls)
      else if (value && typeof value === 'object') identityCalls(value)
    }
  }
  identityCalls(parse(main, { sourceType: 'unambiguous' }))
  assert(identities.includes('setName') && identities.includes('setAppUserModelId'), '正式运行时身份调用缺失')
  assert(!entries.some(n => /(?:^|\/)(?:latest.*\.ya?ml|app-update\.yml)$/.test(n)), '禁止混入另一套更新 feed')
  const asarSha256 = sha(readFileSync(asar))
  if (sharedAsar) assert.equal(asarSha256, sharedAsar, '四个附件 app.asar 不是同一完整生产构建')
  else sharedAsar = asarSha256
  report.checks.push({ artifact, target, appAsarSha256: asarSha256, rootPackage: { name: manifest.name, version: manifest.version }, outFilesByteIdentical: built.length, noSdkZodBundledCliOrNativeBinding: 'PASS', runtimeDependencyManifests: manifests })
}
function auditPe(exe, artifact, setup = false) {
  const bytes = readFileSync(exe), offset = bytes.readUInt32LE(0x3c)
  assert.equal(bytes.toString('ascii', offset, offset + 4), 'PE\0\0')
  assert.equal(bytes.readUInt16LE(offset + 4), setup ? 0x14c : 0x8664, 'PE 架构错误')
  const pe = ResEdit.NtExecutable.from(bytes, { ignoreCert: true }), res = ResEdit.NtExecutableResource.from(pe)
  const versions = ResEdit.Resource.VersionInfo.fromEntries(res.entries)
  assert(versions.length > 0, 'PE 缺少版本资源')
  const values = versions.map(v => {
    assert.equal(v.fixedInfo.fileVersionMS, 4); assert.equal(v.fixedInfo.fileVersionLS, 2 << 16)
    assert.equal(v.fixedInfo.productVersionMS, 4); assert.equal(v.fixedInfo.productVersionLS, 2 << 16)
    const strings = v.getAllLanguagesForStringValues().map(l => ({ language: l, values: v.getStringValues(l) }))
    assert(strings.length > 0)
    for (const s of strings) {
      assert.equal(s.values.ProductName, PRODUCT, 'PE ProductName 错误')
      assert(/^0\.4\.2(?:\.0)?$/.test(s.values.FileVersion), 'PE FileVersion 字符串错误')
      assert(/^0\.4\.2(?:\.0)?$/.test(s.values.ProductVersion), 'PE ProductVersion 字符串错误')
      if (!setup) assert.equal(s.values.InternalName, PRODUCT, 'PE InternalName 错误')
    }
    return { fixedFileVersion: '0.4.2.0', fixedProductVersion: '0.4.2.0', strings }
  })
  report.checks.push({ artifact, pe: setup ? 'x86 NSIS bootstrap / x64 payload' : 'x64', exeSha256: sha(bytes), versionResources: values })
}
function fileTree(dir) {
  const tree = {}
  walk(dir, (n, f, st) => { assert(!st.isSymbolicLink(), `Windows 负载不允许链接：${n}`); if (st.isFile()) tree[n] = { bytes: st.size, sha256: sha(readFileSync(f)) } })
  return tree
}
function auditWindows(archive, nsis) {
  const wd = join(work, nsis ? 'nsis' : 'portable'); mkdirSync(wd)
  let metadata
  if (nsis) {
    metadata = JSON.parse(run('python3', [join(root, 'scripts/verify-classic-nsis.py'), join(out, archive)]))
    auditPe(join(out, archive), archive, true)
    run('7z', ['e', '-y', `-o${wd}`, join(out, archive), '$PLUGINSDIR/app-64.7z'])
    assert(existsSync(join(wd, 'app-64.7z')), '未从最终 NSIS 提取 x64 负载')
    run('7z', ['x', '-y', `-o${wd}`, join(wd, 'app-64.7z')]); rmSync(join(wd, 'app-64.7z'))
  } else {
    metadata = JSON.parse(run('python3', [join(root, 'scripts/verify-stable-zip.py'), join(out, archive), 'win']))
    run('unzip', ['-q', join(out, archive), '-d', wd])
  }
  const exe = join(wd, `${PRODUCT}.exe`)
  assert(existsSync(exe) && !existsSync(join(wd, 'DeskCodeClassicPreview.exe')) && !existsSync(join(wd, 'DeskCodePreview.exe')), 'Windows 正式 EXE 文件名错误')
  auditPe(exe, archive); audit(join(wd, 'resources'), 'win32-x64', archive)
  const tree = fileTree(wd)
  let comparison
  if (nsis) comparison = compareWindowsPayloads(portableTree, tree)
  else portableTree = tree
  report.checks.push({ artifact: archive, archiveMetadata: metadata, payloadFiles: Object.keys(tree).length, portableNsisPayloadComparison: comparison || 'BASELINE' })
  rmSync(wd, { recursive: true, force: true })
}
function auditMac(app, artifact) {
  const info = JSON.parse(run('python3', ['-c', 'import plistlib,json,sys;print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))', join(app, 'Contents/Info.plist')]))
  assert.equal(info.CFBundleIdentifier, APP_ID); assert.equal(info.CFBundleName, PRODUCT)
  assert.equal(info.CFBundleExecutable, PRODUCT); assert.equal(info.CFBundleShortVersionString, VERSION); assert.equal(info.CFBundleVersion, VERSION)
  run(process.execPath, [join(root, 'scripts/verify-classic-mac-signatures.mjs'), app])
  audit(join(app, 'Contents/Resources'), 'darwin-arm64', artifact)
  report.checks.push({ artifact, macBundle: { identifier: info.CFBundleIdentifier, name: info.CFBundleName, executable: info.CFBundleExecutable, shortVersion: info.CFBundleShortVersionString, version: info.CFBundleVersion }, signatures: 'PASS' })
}
try {
  assertFrozen(root, contentState(provenance))
  for (const name of Object.keys(lock.packages)) noBundled(name)
  assert.equal(readFileSync(join(out, 'SHA256SUMS'), 'utf8'), readFileSync(join(out, 'SHA256SUMS.txt'), 'utf8'))
  const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8').trim().split('\n').map(line => line.trim().split(/\s+/))
  assert(sums.every(s => s.length === 2 && /^[a-f0-9]{64}$/.test(s[0])), 'SHA256SUMS 格式错误')
  assert.deepEqual(sums.map(s => s[1]).sort(), selected.slice().sort(), '交付含非预期产物')
  for (const name of selected) {
    const hash = await digest(join(out, name)); assert.equal(hash, sums.find(s => s[1] === name)[0], `最终附件摘要不符：${name}`)
    report.artifacts.push({ name, sha256: hash, bytes: statSync(join(out, name)).size })
  }
  if (selected.includes(maczip)) {
    const signed = JSON.parse(readFileSync(join(out, 'signed-app-tree.json')))
    const original = join(root, 'release/stable', VERSION, `mac/mac-arm64/${PRODUCT}.app`)
    if (existsSync(original)) assert.deepEqual(appTree(original), signed, '已签名 app 基线改变')
    const md = join(work, 'maczip'); mkdirSync(md)
    const metadata = JSON.parse(run('python3', [join(root, 'scripts/verify-stable-zip.py'), join(out, maczip), 'mac']))
    run('unzip', ['-q', join(out, maczip), '-d', md])
    const app = join(md, PRODUCT + '.app')
    assert.deepEqual(appTree(app), signed, '最终 Mac ZIP 的字节/权限/链接与已签名 app 不一致')
    auditMac(app, maczip)
    report.checks.push({ artifact: maczip, zipMetadata: metadata, signedTreeBytesModesLinks: 'PASS' })
    rmSync(md, { recursive: true, force: true })
    report.checks.push({ artifact: dmg, dmg: verifyDmg({ image: join(out, dmg), expectedTree: signed, inspect: resources => auditMac(resolve(resources, '../..'), dmg) }) })
  }
  if (selected.includes(winzip)) { auditWindows(winzip, false); auditWindows(win, true) }
  assertFrozen(root, contentState(provenance))
  report.sharedAppAsarSha256 = sharedAsar
  writeFileSync(join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log('PASS：最终 Mac ZIP/DMG、Windows portable ZIP/NSIS 全部真实解包；同一 ASAR、完整 out、签名/权限/链接、正式身份及 EXE 版本资源通过。未发布。')
} catch (error) {
  report.status = 'FAIL'; report.error = String(error.stack || error)
  if (existsSync(out)) writeFileSync(join(out, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
  throw error
} finally { rmSync(work, { recursive: true, force: true }) }
