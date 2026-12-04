#!/usr/bin/env node
// Local preview only. No release API; no writes to production output/channels.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureRcodesign } from './release.mjs'
import { ensureMkbom, buildMacPkg } from './macpkg.mjs'
import { ensureDmgTools, buildMacDmg } from './macdmg.mjs'
import { assertFrozen, contentState, requireFreshBuild, snapshot } from './preview-build-state.mjs'
import { appTree } from './verify-preview-dmg.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert(/^\d+\.\d+\.\d+-preview\.\d+$/.test(pkg.version) && pkg.name === 'deskcode-preview' && pkg.build.appId === 'com.deskcode.preview' && pkg.build.productName === 'DeskCodePreview' && pkg.build.nsis.guid === 'ad7f3dad-3ce5-4621-91ab-0be12fbce2e6', '预览版本号或独立安装身份不符')
const args = process.argv.slice(2)
assert(args.every(a => ['--only=mac', '--only=win', '--use-built', '--check-only'].includes(a)), '仅支持 --only=mac|win、--use-built、--check-only；不支持发布。')
assert(args.filter(a => a.startsWith('--only=')).length <= 1, '不能重复指定目标')
const only = args.find(a => a.startsWith('--only='))?.slice(7)
const mac = only ? only === 'mac' : process.platform !== 'win32'
const win = only ? only === 'win' : process.platform !== 'darwin'
const out = join(root, 'release', 'preview', pkg.version)
const delivery = resolve(root, '..', `deskcode-${pkg.version}`)
const stem = `DeskCodePreview-${pkg.version}`
const run = (bin, argv) => new Promise((res, rej) => {
  const child = spawn(bin, argv, { cwd: root, stdio: 'inherit', env: { ...process.env, WINEDEBUG: '-all' }, shell: process.platform === 'win32' && bin === 'npm' })
  child.once('error', rej)
  child.once('exit', code => code === 0 ? res() : rej(new Error(`${bin} 退出码 ${code}`)))
})
const cli = argv => run(process.execPath, [join(root, 'node_modules/electron-builder/cli.js'), ...argv])
let state
if (args.includes('--use-built')) {
  state = requireFreshBuild(root)
  console.log('使用唯一构建者成功构建的 out；不会调用 npm run build。')
} else {
  // Existing future standalone use: this process is the sole build owner.
  // In a coordinated/shared session always use --use-built after the success marker.
  console.log('本次进程将作为唯一构建者；共享构建请改用 --use-built。')
  await run('npm', ['run', 'typecheck'])
  await run('npm', ['run', 'build'])
  state = snapshot(root)
}
const frozen = contentState(state)
assertFrozen(root, frozen)
if (args.includes('--check-only')) { console.log('构建完整且新鲜，身份正确；检查结束，未打包、未发布。'); process.exit(0) }
mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'build-provenance.json'), JSON.stringify(state, null, 2) + '\n')
const packages = []
async function buildMac() {
  const target = join(out, 'mac'), app = join(target, 'mac-arm64/DeskCodePreview.app')
  rmSync(target, { recursive: true, force: true })
  console.log('打包 M 系列 Mac 独立预览版（DMG 优先，PKG 兼容）…')
  await cli(['--mac', '--dir', '--arm64', '--publish', 'never', `-c.directories.output=${target}`])
  assertFrozen(root, frozen)
  if (process.platform === 'darwin') await run('codesign', ['--verify', '--deep', '--strict', app])
  else {
    const signer = await ensureRcodesign()
    assert(signer, '当前主机不能为 M 系列 Mac 预览版签名')
    await run(signer, ['sign', app])
  }
  assert(existsSync(join(app, 'Contents/_CodeSignature/CodeResources')), '缺少本地应用签名')
  writeFileSync(join(out, 'signed-app-tree.json'), JSON.stringify(appTree(app), null, 2) + '\n')
  const dmg = `${stem}-mac-arm64.dmg`
  await buildMacDmg({ app, out: join(out, dmg), root, tools: process.platform === 'darwin' ? undefined : ensureDmgTools(join(root, '.cache')) })
  packages.push(dmg)
  const name = `${stem}-mac-arm64.pkg`, mkbom = ensureMkbom(join(root, '.cache'))
  await buildMacPkg({ app, out: join(out, name), mkbom })
  await run('python3', [join(root, 'scripts/verify-mac-pkg-permissions.py'), join(out, name), '--app', 'DeskCodePreview.app', '--lsbom', process.platform === 'darwin' ? '/usr/bin/lsbom' : join(dirname(mkbom), 'lsbom')])
  packages.push(name)
}
async function buildWin() {
  console.log('打包 Windows x64 独立预览安装器…')
  const name = `${stem}-win-x64-setup.exe`
  rmSync(join(out, name), { force: true })
  await cli(['--win', 'nsis', '--x64', '--publish', 'never', `-c.directories.output=${out}`, '-c.win.signAndEditExecutable=true'])
  assert(existsSync(join(out, name)), '缺少 Windows 预览安装程序')
  packages.push(name)
}
// Sequential to limit space/IO and eliminate concurrent builder staging.
if (mac) await buildMac()
if (win) await buildWin()
assertFrozen(root, frozen)
const sums = []
for (const name of packages.sort()) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(join(out, name))) hash.update(bytes)
  sums.push(`${hash.digest('hex')}  ${name}`)
}
writeFileSync(join(out, 'SHA256SUMS.txt'), sums.join('\n') + '\n')
await run(process.execPath, [join(root, 'scripts/verify-preview.mjs'), ...(only ? [`--only=${only}`] : [])])
assertFrozen(root, frozen)
mkdirSync(delivery, { recursive: true })
// Only this version's deliverables; no update YAML, production zip, or previous previews.
for (const name of [...packages, 'SHA256SUMS.txt', 'build-provenance.json', 'verification.json', ...(mac ? ['signed-app-tree.json'] : [])]) copyFileSync(join(out, name), join(delivery, name))
await run(process.execPath, [join(root, 'scripts/verify-preview.mjs'), `--out=${delivery}`, ...(only ? [`--only=${only}`] : [])])
console.log(`交付就绪：${delivery}。Mac 首选 DMG；PKG 可选。未发布、未覆盖正式更新频道或旧预览。`)
