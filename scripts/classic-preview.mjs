#!/usr/bin/env node
// 兼容既有脚本文件名的正式本地打包入口；绝不自行编译、发布、打标签或写其他 worktree。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFrozen, contentState, requireFreshBuild } from './classic-build-state.mjs'
import { buildMacDmg } from './macdmg.mjs'
import { appTree } from './verify-classic-dmg.mjs'
import { dmgTools, identity, PRODUCT, VERSION, signer } from './classic-packaging-tools.mjs'
import { PACKAGING_FREE_BYTES, VERIFICATION_FREE_BYTES } from './stable-release-config.mjs'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
identity(JSON.parse(readFileSync(join(root, 'package.json'))))
const args = process.argv.slice(2)
assert(args.every(a => ['--only=mac', '--only=win', '--check-only', '--use-built', '--verify-existing'].includes(a)), '仅支持 --only=mac|win、--use-built、--check-only、--verify-existing；拒绝发布参数。')
assert(args.filter(a => a.startsWith('--only=')).length <= 1, '平台参数重复')
const only = args.find(a => a.startsWith('--only='))?.slice(7), targets = only ? [only] : ['mac', 'win']
const out = join(root, 'release/stable', VERSION), delivery = resolve(root, '..', `deskcode-${VERSION}`), stem = `${PRODUCT}-${VERSION}`
const state = requireFreshBuild(root), frozen = contentState(state)
assertFrozen(root, frozen)
console.log('仅消费唯一构建者的完整 out 指纹；本工具不调用 build。')
if (args.includes('--check-only')) { console.log('PASS：正式身份和完整构建冻结指纹一致。'); process.exit(0) }
const existing = args.includes('--verify-existing')
for (const disk of [root, '/tmp']) {
  const s = statfsSync(disk), free = s.bavail * s.bsize, required = existing ? VERIFICATION_FREE_BYTES : PACKAGING_FREE_BYTES
  assert(free >= required, `${disk} 可用 ${(free / 1024 ** 3).toFixed(2)} GiB；本次需要保守余量 ${required / 1024 ** 3} GiB，拒绝打包且不自动清理。`)
}
mkdirSync(out, { recursive: true })
if (existing) assertFrozen(root, contentState(JSON.parse(readFileSync(join(out, 'build-provenance.json')))))
else writeFileSync(join(out, 'build-provenance.json'), JSON.stringify(state, null, 2) + '\n')
const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false', WINEDEBUG: '-all', WINEPREFIX: join(root, '.cache/classic-wine') }
const run = (bin, argv, extra = {}) => new Promise((res, rej) => {
  console.log('执行：', bin, argv.join(' '))
  const child = spawn(bin, argv, { cwd: root, stdio: 'inherit', env, ...extra })
  child.once('error', rej); child.once('exit', code => code === 0 ? res() : rej(new Error(`${bin} 退出码 ${code}`)))
})
const cli = argv => run(process.execPath, [join(root, 'node_modules/electron-builder/cli.js'), ...argv])
const artifacts = targets.flatMap(t => t === 'mac' ? [`${stem}-mac-arm64.zip`, `${stem}-mac-arm64.dmg`] : [`${stem}-win-x64.zip`, `${stem}-win-x64-setup.exe`])
if (targets.includes('mac') && !existing) {
  const target = join(out, 'mac'), appDir = join(target, 'mac-arm64'), app = join(appDir, `${PRODUCT}.app`)
  rmSync(target, { recursive: true, force: true })
  await cli(['--mac', '--dir', '--arm64', '--publish', 'never', `-c.directories.output=${target}`])
  assertFrozen(root, frozen)
  if (process.platform === 'darwin') await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
  else await run(signer(), ['-C', '/dev/null', 'sign', app])
  assert(existsSync(join(app, 'Contents/_CodeSignature/CodeResources')), '完整 app 签名缺失')
  await run(process.execPath, [join(root, 'scripts/verify-classic-mac-signatures.mjs'), app, `--report=${join(out, 'mac-signatures.json')}`])
  writeFileSync(join(out, 'signed-app-tree.json'), JSON.stringify(appTree(app), null, 2) + '\n')
  const zip = join(out, `${stem}-mac-arm64.zip`)
  rmSync(zip, { force: true })
  // 必须在完整 app 签名之后生成；-y 保留符号链接，Unix execute mode 原样保留。
  await run('zip', ['-ryqX9', zip, `${PRODUCT}.app`], { cwd: appDir })
  const py = process.env.DESKCODE_LAYOUT_PYTHON || (existsSync('/tmp/dmgpy/bin/python') ? '/tmp/dmgpy/bin/python' : 'python3')
  await run(py, [join(root, 'scripts/classic-dmg-layout.py')])
  await buildMacDmg({ app, out: join(out, `${stem}-mac-arm64.dmg`), root, tools: process.platform === 'darwin' ? undefined : dmgTools() })
  assertFrozen(root, frozen)
}
if (targets.includes('win') && !existing) {
  for (const n of artifacts.filter(n => n.includes('-win-'))) rmSync(join(out, n), { force: true })
  // 必须编辑 EXE 版本资源；仅重命名 Electron.exe 不满足正式合同。
  await cli(['--win', 'zip', 'nsis', '--x64', '--publish', 'never', `-c.directories.output=${out}`, '-c.win.signAndEditExecutable=true'])
  assertFrozen(root, frozen)
}
const lines = []
for (const name of artifacts.slice().sort()) {
  assert(existsSync(join(out, name)), `缺少正式产物：${name}`)
  const hash = createHash('sha256'); for await (const b of createReadStream(join(out, name))) hash.update(b)
  lines.push(`${hash.digest('hex')}  ${name}`)
}
if (!existing) for (const name of ['SHA256SUMS', 'SHA256SUMS.txt']) writeFileSync(join(out, name), lines.join('\n') + '\n')
mkdirSync(delivery, { recursive: true })
const extras = ['SHA256SUMS', 'SHA256SUMS.txt', 'build-provenance.json', ...(targets.includes('mac') ? ['signed-app-tree.json', 'mac-signatures.json'] : [])]
await run(process.execPath, [join(root, 'scripts/verify-legacy-helper-contract.mjs'), `--report=${join(delivery, 'legacy-helper-contract.json')}`])
for (const name of [...artifacts, ...extras]) copyFileSync(join(out, name), join(delivery, name))
copyFileSync(join(root, 'build/release-install.md'), join(delivery, '安装说明.md'))
for (const [source, destination] of [[`docs/releases/${VERSION}.md`, '发布说明.md'], [`docs/usage-${VERSION}.md`, '新功能与使用提示.md']]) {
  assert(existsSync(join(root, source)), `缺少本版说明：${source}`)
  const text = readFileSync(join(root, source), 'utf8')
    .replaceAll(`(../usage-${VERSION}.md)`, '(新功能与使用提示.md)')
    .replaceAll('(../../build/release-install.md)', '(安装说明.md)')
  writeFileSync(join(delivery, destination), text)
}
// 核验交付的最终附件，而非仅检查暂存目录。
await run(process.execPath, [join(root, 'scripts/verify-classic-preview.mjs'), `--out=${delivery}`, ...(only ? [`--only=${only}`] : [])])
copyFileSync(join(delivery, 'verification.json'), join(out, 'verification.json'))
assertFrozen(root, frozen)
console.log(`正式本地交付完成：${delivery}；未发布、未打标签。`)
