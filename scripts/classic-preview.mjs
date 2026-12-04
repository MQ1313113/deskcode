#!/usr/bin/env node
// 本地离线打包；不编译、不发布、不打标签、不写其他 worktree。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFrozen, contentState, requireFreshBuild } from './classic-build-state.mjs'
import { buildMacDmg } from './macdmg.mjs'
import { appTree } from './verify-classic-dmg.mjs'
import { dmgTools, identity, PRODUCT, VERSION, signer } from './classic-packaging-tools.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
identity(pkg)
const args = process.argv.slice(2)
assert(args.every(a => ['--only=mac', '--only=win', '--check-only', '--use-built', '--verify-existing'].includes(a)), '仅支持 --only=mac|win、--use-built、--check-only、--verify-existing；任何发布参数均被拒绝。')
assert(args.filter(a => a.startsWith('--only=')).length <= 1, '平台参数重复')
const only = args.find(a => a.startsWith('--only='))?.slice(7)
const targets = only ? [only] : ['mac', 'win']
const out = join(root, 'release/classic-preview', VERSION)
const delivery = resolve(root, '..', `deskcode-${VERSION}`)
const stem = `${PRODUCT}-${VERSION}`
const state = requireFreshBuild(root), frozen = contentState(state)
assertFrozen(root, frozen)
console.log('仅消费唯一构建者的完整 out 指纹；本工具绝不调用 build。')
if (args.includes('--check-only')) { console.log('PASS：身份和父构建冻结指纹一致。'); process.exit(0) }
mkdirSync(out, { recursive: true })
const existing = args.includes('--verify-existing')
if (existing) assertFrozen(root, contentState(JSON.parse(readFileSync(join(out, 'build-provenance.json'), 'utf8'))))
else writeFileSync(join(out, 'build-provenance.json'), JSON.stringify(state, null, 2) + '\n')
const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', WINEDEBUG: '-all', WINEPREFIX: join(root, '.cache/classic-wine') }
const run = (bin, argv, extra = {}) => new Promise((res, rej) => {
  console.log('执行：', bin, argv.join(' '))
  const child = spawn(bin, argv, { cwd: root, stdio: 'inherit', env, ...extra })
  child.once('error', rej)
  child.once('exit', code => code === 0 ? res() : rej(new Error(`${bin} 退出码 ${code}`)))
})
const cli = argv => run(process.execPath, [join(root, 'node_modules/electron-builder/cli.js'), ...argv])
const artifacts = existing ? targets.map(target => `${stem}-${target === 'mac' ? 'mac-arm64.dmg' : 'win-x64-setup.exe'}`) : []
if (targets.includes('mac') && !existing) {
  const target = join(out, 'mac'), app = join(target, `mac-arm64/${PRODUCT}.app`)
  rmSync(target, { recursive: true, force: true })
  await cli(['--mac', '--dir', '--arm64', '--publish', 'never', `-c.directories.output=${target}`])
  assertFrozen(root, frozen)
  if (process.platform === 'darwin') await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
  else await run(signer(), ['-C', '/dev/null', 'sign', app])
  assert(existsSync(join(app, 'Contents/_CodeSignature/CodeResources')), '完整 app 签名缺失')
  await run(process.execPath, [join(root, 'scripts/verify-classic-mac-signatures.mjs'), app, `--report=${join(out, 'mac-signatures.json')}`])
  writeFileSync(join(out, 'signed-app-tree.json'), JSON.stringify(appTree(app), null, 2) + '\n')
  const layoutPython = process.env.DESKCODE_LAYOUT_PYTHON || (existsSync('/tmp/dmgpy/bin/python') ? '/tmp/dmgpy/bin/python' : 'python3')
  await run(layoutPython, [join(root, 'scripts/classic-dmg-layout.py')])
  const name = `${stem}-mac-arm64.dmg`
  await buildMacDmg({ app, out: join(out, name), root, tools: process.platform === 'darwin' ? undefined : dmgTools() })
  artifacts.push(name)
  assertFrozen(root, frozen)
}
if (targets.includes('win') && !existing) {
  const name = `${stem}-win-x64-setup.exe`
  rmSync(join(out, name), { force: true })
  // Resource editing is required: renamed Electron.exe alone is not product isolation.
  await cli(['--win', 'nsis', '--x64', '--publish', 'never', `-c.directories.output=${out}`, '-c.win.signAndEditExecutable=true'])
  assert(existsSync(join(out, name)), '未产生 Windows x64 NSIS')
  artifacts.push(name)
  assertFrozen(root, frozen)
}
const lines = []
for (const name of artifacts.sort()) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(join(out, name))) hash.update(bytes)
  lines.push(`${hash.digest('hex')}  ${name}`)
}
if (!existing) for (const name of ['SHA256SUMS', 'SHA256SUMS.txt']) writeFileSync(join(out, name), lines.join('\n') + '\n')
await run(process.execPath, [join(root, 'scripts/verify-classic-preview.mjs'), ...(only ? [`--only=${only}`] : [])])
assertFrozen(root, frozen)
mkdirSync(delivery, { recursive: true })
const extras = ['SHA256SUMS', 'SHA256SUMS.txt', 'build-provenance.json', 'verification.json', ...(targets.includes('mac') ? ['signed-app-tree.json', 'mac-signatures.json'] : [])]
// Delivery is version-specific; never copy update YAML, ZIP, old installers or source.
for (const name of [...artifacts, ...extras]) copyFileSync(join(out, name), join(delivery, name))
copyFileSync(join(root, 'build/release-install.md'), join(delivery, '安装说明.md'))
await run(process.execPath, [join(root, 'scripts/verify-classic-preview.mjs'), `--out=${delivery}`, ...(only ? [`--only=${only}`] : [])])
assert(readdirSync(delivery).every(n => [...artifacts, ...extras, '安装说明.md'].includes(n)), '交付目录有非本次产物，拒绝混合交付')
assertFrozen(root, frozen)
console.log(`交付完成：${delivery}；未发布、未打标签、未接触正式更新或旧预览版。`)
