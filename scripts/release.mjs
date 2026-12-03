#!/usr/bin/env node
// DeskCode 发布工具
// 原则：不改动你电脑上的现有环境——需要的辅助工具只会下载到项目内的 .cache/ 目录，删掉它即可还原。
//
// 用法：
//   node scripts/release.mjs build           构建 mac(arm64) / win(x64) 的安装包，生成 SHA256SUMS.txt：
//                                              mac：DeskCode-<版本>-mac-arm64.dmg（拖拽安装）+ .pkg（安装程序）+ .zip（应用内更新用），自动 ad-hoc 签名
//                                              win：DeskCode-<版本>-win-x64-setup.exe（安装程序）+ .zip（应用内更新/免安装）
//                                              在 Linux 上构建 setup.exe 需要 wine（含 32 位支持）；没有 wine 时只出 zip
//   node scripts/release.mjs publish         build + 在 GitHub 上创建 Release 并上传（需要已登录的 gh，且代码已推送）
//   node scripts/release.mjs notes <版本>    打印 CHANGELOG.md 里该版本的更新说明（也会显示在客户端的“更新内容”里）
//                                            加 --page 打印发布页正文（更新说明 + build/release-install.md 安装指南）
// 选项：
//   --skip-build      不重新构建，直接使用 release/ 里已有的包
//   --only=mac|win    只构建一个平台（publish 时需要配合 --allow-partial）
//   --allow-partial   允许只发布一个平台的包
//   --draft           创建为草稿，检查无误后再到网页上点“发布”
//   --repo=owner/name 指定仓库（默认读取 package.json 的 repository）
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildMacPkg, ensureMkbom } from './macpkg.mjs'
import { buildMacDmg, ensureDmgTools } from './macdmg.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const VERSION = pkg.version
const OUT = join(ROOT, 'release')
const CACHE = join(ROOT, '.cache')
const IS_WIN = process.platform === 'win32'

const args = process.argv.slice(2)
const cmd = args.find((a) => !a.startsWith('--')) || 'build'
const flag = (n) => args.includes(`--${n}`)
const opt = (n) => (args.find((a) => a.startsWith(`--${n}=`)) || '').split('=').slice(1).join('=')

const log = (...a) => console.log('•', ...a)
const warn = (...a) => console.warn('⚠', ...a)
const die = (msg, code = 1) => {
  console.error('✗', msg)
  process.exit(code)
}

function run(bin, a, o = {}) {
  const r = spawnSync(bin, a, { cwd: ROOT, stdio: 'inherit', shell: IS_WIN && /^(npm|npx)$/.test(bin), ...o })
  if (r.error) die(`无法执行 ${bin}：${r.error.message}`)
  if (r.status !== 0) die(`${bin} ${a.join(' ')} 失败（退出码 ${r.status}）`)
}
function has(bin, a = ['--version']) {
  const r = spawnSync(bin, a, { stdio: 'ignore', shell: IS_WIN && /^(npm|npx)$/.test(bin) })
  return !r.error && r.status === 0
}
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

// ---------- 仓库 / 更新说明 ----------
function repoFromPkg() {
  const r = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || ''
  const m = /(?:github\.com[/:]|^github:|^)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(String(r).trim())
  return m ? m[1] : ''
}
// 发布页正文：更新说明 + 安装指南（build/release-install.md）。
// 安装指南放在 INSTALL_MARK 之后，客户端的“更新内容”只显示标记之前的部分。
const INSTALL_MARK = '<!-- deskcode:install -->'
function pageNotesFor(ver) {
  const f = join(ROOT, 'build', 'release-install.md')
  const base = notesFor(ver)
  if (!existsSync(f)) return base
  const repo = opt('repo') || repoFromPkg() || 'MQ1313113/deskcode'
  const guide = readFileSync(f, 'utf8').replaceAll('{{VERSION}}', ver).replaceAll('{{REPO}}', repo).trim()
  return `${base}\n\n${INSTALL_MARK}\n\n${guide}\n`
}
function notesFor(ver) {
  const f = join(ROOT, 'CHANGELOG.md')
  if (!existsSync(f)) return `DeskCode v${ver}`
  const lines = readFileSync(f, 'utf8').split(/\r?\n/)
  const esc = ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const start = lines.findIndex((l) => new RegExp(`^##\\s+\\[?v?${esc}\\]?(\\s|$|-)`).test(l))
  if (start < 0) return `DeskCode v${ver}`
  let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l))
  if (end < 0) end = lines.length
  return lines.slice(start + 1, end).join('\n').trim() || `DeskCode v${ver}`
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain && cmd === 'notes') {
  const v = args.filter((a) => !a.startsWith('--'))[1] || VERSION
  console.log(flag('page') ? pageNotesFor(v) : notesFor(v))
  process.exit(0)
}

// ---------- rcodesign：在 Linux 上给 mac 包做 ad-hoc 签名 ----------
const RCODESIGN_VERSION = '0.29.0'
const RCODESIGN_ASSETS = {
  'linux-x64': { file: `apple-codesign-${RCODESIGN_VERSION}-x86_64-unknown-linux-musl`, sha256: 'dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002' },
  'linux-arm64': { file: `apple-codesign-${RCODESIGN_VERSION}-aarch64-unknown-linux-musl`, sha256: '4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f' }
}
export async function ensureRcodesign() {
  const a = RCODESIGN_ASSETS[`${process.platform}-${process.arch}`]
  if (!a) return null
  const dir = join(CACHE, `rcodesign-${RCODESIGN_VERSION}`)
  const bin = join(dir, a.file, 'rcodesign')
  if (existsSync(bin)) return bin
  if (!has('tar', ['--version'])) die('缺少 tar，无法解压 rcodesign。')
  mkdirSync(dir, { recursive: true })
  const url = `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/${RCODESIGN_VERSION}/${a.file}.tar.gz`
  log(`首次使用：下载 mac 签名工具 rcodesign ${RCODESIGN_VERSION}（仅保存在项目内的 .cache/，不影响系统）`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) die(`下载 rcodesign 失败：HTTP ${res.status}（${url}）`)
  const buf = Buffer.from(await res.arrayBuffer())
  const got = createHash('sha256').update(buf).digest('hex')
  if (got !== a.sha256) die(`rcodesign 校验失败（期望 ${a.sha256.slice(0, 12)}…，实际 ${got.slice(0, 12)}…），已放弃。`)
  const tgz = join(dir, `${a.file}.tar.gz`)
  writeFileSync(tgz, buf)
  const r = spawnSync('tar', ['-xzf', tgz, '-C', dir], { stdio: 'inherit' })
  if (r.status !== 0 || !existsSync(bin)) die('解压 rcodesign 失败。')
  chmodSync(bin, 0o755)
  return bin
}

// ---------- 构建 ----------
function ensureDeps() {
  if (!existsSync(join(ROOT, 'node_modules'))) {
    log('未发现 node_modules，正在安装项目依赖（npm ci，仅安装到项目内）…')
    run('npm', existsSync(join(ROOT, 'package-lock.json')) ? ['ci'] : ['install'])
  }
}
const macZip = () => join(OUT, `DeskCode-${VERSION}-mac-arm64.zip`)
const macPkg = () => join(OUT, `DeskCode-${VERSION}-mac-arm64.pkg`)
const macDmg = () => join(OUT, `DeskCode-${VERSION}-mac-arm64.dmg`)
const winZip = () => join(OUT, `DeskCode-${VERSION}-win-x64.zip`)
const winSetup = () => join(OUT, `DeskCode-${VERSION}-win-x64-setup.exe`)

// mac 安装程序（.pkg）：双击 → 继续 → 安装 → 自动打开；不需要手动拖到“应用程序”，也不需要执行 xattr
async function buildPkg(app) {
  log('生成 mac 安装程序（.pkg）…')
  rmSync(macPkg(), { force: true })
  let mkbom
  try {
    mkbom = ensureMkbom(CACHE)
  } catch (e) {
    warn(`无法准备 mkbom（${e.message}），跳过 .pkg，只发布 .zip。`)
    return
  }
  const r = await buildMacPkg({ app, out: macPkg(), mkbom })
  log(`mac 安装程序已生成：${macPkg()}（${r.files} 个文件）`)
}

// mac 磁盘映像（.dmg）：打开后把 DeskCode 拖到 Applications，窗口背景里写着首次打开的放行步骤
async function buildDmg(app) {
  log('生成 mac 磁盘映像（.dmg）…')
  rmSync(macDmg(), { force: true })
  let tools
  if (process.platform !== 'darwin') {
    try {
      tools = ensureDmgTools(CACHE)
    } catch (e) {
      warn(`无法准备生成 dmg 的工具（${e.message}），跳过 .dmg。`)
      return
    }
  }
  const t0 = Date.now()
  const r = await buildMacDmg({ app, out: macDmg(), root: ROOT, tools })
  log(`mac 磁盘映像已生成：${macDmg()}（${(r.size / 1048576).toFixed(1)} MB，${r.files} 个文件，${r.links} 个符号链接，${((Date.now() - t0) / 1000).toFixed(0)} 秒）`)
}

async function buildMac() {
  log(`构建 mac (Apple Silicon) 包 v${VERSION}…`)
  run('npm', ['run', 'dist:mac-zip'])
  const appDir = join(OUT, 'mac-arm64')
  const app = join(appDir, 'DeskCode.app')
  if (!existsSync(app)) die(`没有找到 ${app}`)
  if (process.platform === 'darwin') {
    // 在 Mac 上，electron-builder 的 afterPack 钩子已经用 codesign 做过 ad-hoc 签名
    const r = spawnSync('codesign', ['--verify', '--deep', app], { stdio: 'inherit' })
    if (r.status !== 0) warn('codesign 校验没有通过，请检查上面的输出。')
    await buildPkg(app)
    await buildDmg(app)
    return
  }
  const rc = await ensureRcodesign()
  if (!rc) {
    warn(`当前系统（${process.platform}-${process.arch}）无法给 mac 包签名。未签名的包在 Apple Silicon 上会提示“已损坏”——请在 Mac 或 Linux 上构建 mac 包。`)
    return
  }
  if (!has('zip', ['-v'])) die('缺少 zip 命令（Linux 上可用系统包管理器安装 zip），无法重新打包 mac 包。')
  log('给 DeskCode.app 做 ad-hoc 签名（rcodesign）…')
  run(rc, ['sign', app])
  if (!existsSync(join(app, 'Contents', '_CodeSignature', 'CodeResources'))) die('签名后没有找到 _CodeSignature/CodeResources，签名可能失败。')
  rmSync(macZip(), { force: true })
  rmSync(`${macZip()}.blockmap`, { force: true })
  // -y 保留符号链接，-X 去掉多余的文件属性：.app 里的框架依赖符号链接，丢了应用就打不开
  run('zip', ['-ryqX9', macZip(), 'DeskCode.app'], { cwd: appDir })
  log('mac 包已重新打包（含签名）：', macZip())
  await buildPkg(app)
  await buildDmg(app)
}
function buildWin() {
  log(`构建 Windows (x64) 包 v${VERSION}…`)
  // 在 Linux 上，NSIS 安装程序和 exe 图标/版本信息都要借助 wine；Windows 上原生就行
  const canNsis = IS_WIN || has('wine', ['--version'])
  rmSync(winSetup(), { force: true })
  run('npm', ['run', 'build'])
  if (canNsis) {
    run('npx', ['electron-builder', '--win', 'zip', 'nsis', '--x64', '--publish', 'never', '-c.win.signAndEditExecutable=true'], { env: { ...process.env, WINEDEBUG: process.env.WINEDEBUG || '-all' } })
    if (!existsSync(winSetup())) die(`没有生成 ${winSetup()}`)
  } else {
    warn('没有找到 wine：这次只生成 Windows 的 zip，不生成 setup.exe（Ubuntu 上可执行 sudo dpkg --add-architecture i386 && sudo apt install wine wine32:i386 后重试）。')
    run('npx', ['electron-builder', '--win', 'zip', '--x64', '--publish', 'never'])
  }
}

function collect() {
  const files = [macDmg(), macPkg(), macZip(), winSetup(), winZip()].filter((f) => existsSync(f))
  return files
}
function writeSums(files) {
  const lines = files.map((f) => `${sha256(f)}  ${f.split(/[\\/]/).pop()}`)
  const p = join(OUT, 'SHA256SUMS.txt')
  writeFileSync(p, lines.join('\n') + '\n')
  return p
}

async function build() {
  const only = opt('only')
  if (!flag('skip-build')) {
    ensureDeps()
    log('类型检查…')
    run('npm', ['run', 'typecheck'])
    if (!only || only === 'mac') await buildMac()
    if (!only || only === 'win') buildWin()
  }
  const files = collect()
  if (!files.length) die('release/ 里没有找到本版本的安装包。')
  const sums = writeSums(files)
  console.log('\n产物（v' + VERSION + '）：')
  for (const f of [...files, sums]) console.log(`  ${(statSync(f).size / 1048576).toFixed(1).padStart(7)} MB  ${f}`)
  return [...files, sums]
}

async function publish() {
  const repo = opt('repo') || repoFromPkg()
  if (!repo) die('不知道要发布到哪个仓库：请在 package.json 里设置 repository，或加 --repo=用户名/仓库名。')
  if (!has('gh')) {
    die(`没有找到 GitHub 命令行工具 gh。\n  方案一：安装 gh 并执行 gh auth login 后重试；\n  方案二：打开 https://github.com/${repo}/releases/new ，标签填 v${VERSION}，把 release/ 里的 DeskCode-${VERSION}-*（.dmg / .pkg / .zip / -setup.exe）和 SHA256SUMS.txt 拖进去发布，更新说明可用 node scripts/release.mjs notes --page 生成。`, 2)
  }
  if (spawnSync('gh', ['release', 'view', `v${VERSION}`, '--repo', repo], { stdio: 'ignore' }).status === 0) {
    die(`v${VERSION} 已经发布过了。请先在 package.json 里提升版本号（并在 CHANGELOG.md 里写好更新说明）。`)
  }
  const files = await build()
  if (!flag('allow-partial') && (!existsSync(macZip()) || !existsSync(winZip()))) die('mac 或 Windows 的包缺失；如确实只想发布一个平台，请加 --allow-partial。')
  const notes = join(CACHE, `notes-${VERSION}.md`)
  mkdirSync(CACHE, { recursive: true })
  writeFileSync(notes, pageNotesFor(VERSION))
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim()
  log(`创建 GitHub Release v${VERSION} → ${repo}`)
  run('gh', ['release', 'create', `v${VERSION}`, ...files, '--repo', repo, '--title', `DeskCode v${VERSION}`, '--notes-file', notes, ...(head ? ['--target', head] : []), ...(flag('draft') ? ['--draft'] : [])])
  console.log(`\n✓ 已发布：https://github.com/${repo}/releases/tag/v${VERSION}`)
}

if (isMain) {
  if (VERSION.includes('-') && ['build', 'publish'].includes(cmd)) die('当前是独立预览分支。请使用 npm run release 生成本地预览；已阻止构建或发布正式频道。')
  if (cmd === 'build') await build()
  else if (cmd === 'publish') await publish()
  else die(`未知命令：${cmd}（可用：build / publish / notes）`)
}
