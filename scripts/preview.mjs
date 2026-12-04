#!/usr/bin/env node
// 只构建独立预览安装器；不访问发布接口，也不会使用正式版安装标识。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureRcodesign } from './release.mjs'
import { ensureMkbom, buildMacPkg } from './macpkg.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (!/^\d+\.\d+\.\d+-preview\.\d+$/.test(pkg.version) || pkg.name !== 'deskcode-preview' || pkg.build.appId !== 'com.deskcode.preview' || pkg.build.productName !== 'DeskCodePreview' || pkg.build.nsis.guid !== 'ad7f3dad-3ce5-4621-91ab-0be12fbce2e6') throw new Error('预览版本号或安装身份不符，已停止。')
const out = join(root, 'release', 'preview')
const stem = `DeskCodePreview-${pkg.version}`
const run = (bin, args) => new Promise((res, rej) => {
  const child = spawn(bin, args, { cwd: root, stdio: 'inherit', env: { ...process.env, WINEDEBUG: '-all' }, shell: process.platform === 'win32' && bin === 'npm' })
  child.once('error', rej)
  child.once('exit', code => code === 0 ? res() : rej(new Error(`${bin} 退出码 ${code}`)))
})
const cli = (args) => run(process.execPath, [join(root, 'node_modules/electron-builder/cli.js'), ...args])
const arg = process.argv.find(a => a.startsWith('--only='))?.slice(7)
if (arg && !['mac', 'win'].includes(arg)) throw new Error('目标应为 mac 或 win')
const mac = arg ? arg === 'mac' : process.platform !== 'win32'
const win = arg ? arg === 'win' : process.platform !== 'darwin'
mkdirSync(out, {recursive:true})
await run('npm', ['run', 'typecheck'])
await run('npm', ['run', 'build'])
const packages = []
async function buildMac() {
  console.log('正在打包 M 系列 Mac 预览版…')
  const target = join(out, 'mac'), app = join(target, 'mac-arm64/DeskCodePreview.app')
  await cli(['--mac', '--dir', '--arm64', '--publish', 'never', `-c.directories.output=${target}`])
  if (process.platform === 'darwin') await run('codesign', ['--verify', '--deep', '--strict', app])
  else {
    const signer = await ensureRcodesign()
    if (!signer) throw new Error('当前主机不能为 M 系列 Mac 预览版签名。')
    await run(signer, ['sign', app])
  }
  if (!existsSync(join(app, 'Contents/_CodeSignature/CodeResources'))) throw new Error('预览版缺少本地签名。')
  const name = `${stem}-mac-arm64.pkg`
  const mkbom = ensureMkbom(join(root,'.cache'))
  await buildMacPkg({app, out:join(out,name), mkbom})
  await run('python3', [join(root,'scripts/verify-mac-pkg-permissions.py'), join(out,name), '--app', 'DeskCodePreview.app', '--lsbom', join(dirname(mkbom),'lsbom')])
  console.log('Mac 安装程序已就绪：',name); packages.push(name)
}
async function buildWin() {
  console.log('正在打包 Windows 64 位独立预览版…')
  const name = `${stem}-win-x64-setup.exe`
  rmSync(join(out,name),{force:true})
  await cli(['--win','nsis','--x64','--publish','never',`-c.directories.output=${out}`, '-c.win.signAndEditExecutable=true'])
  if (!existsSync(join(out,name))) throw new Error('缺少 Windows 预览安装程序。')
  console.log('Windows 安装程序已就绪：',name); packages.push(name)
}
await Promise.all([...(win?[buildWin()]:[]), ...(mac?[buildMac()]:[])])
const sums = []
for (const name of packages.sort()) {
  const hash = createHash('sha256'); for await (const bytes of createReadStream(join(out,name))) hash.update(bytes)
  sums.push(`${hash.digest('hex')}  ${name}`)
}
writeFileSync(join(out,'SHA256SUMS.txt'),sums.join('\n')+'\n')
console.log(`已在本地生成预览与校验清单：${out}。没有发布到正式更新频道。`)
