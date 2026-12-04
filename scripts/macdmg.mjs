// 生成 macOS 磁盘映像（.dmg）：双击打开后显示“把 DeskCode 拖到 Applications”的安装窗口，附首次打开的放行步骤。
//
// Linux 上不依赖 Mac 自带的 hdiutil：
//   1) mkfs.hfsplus（hfsprogs）新建一个空白 HFS+ 卷，卷名 DeskCode；
//   2) libdmg-hfsplus 的 hfsplus 工具把文件写进卷里（Mozilla / Tor 浏览器在 Linux 上出 Mac 包也是这么做的）；
//   3) libdmg-hfsplus 的 dmg 工具压缩成 LZMA 格式的 .dmg（macOS 10.15+ 原生支持，Apple 芯片的 Mac 都可以打开）。
//
// 卷里的内容：
//   DeskCode.app                  已签名的应用（Electron 框架内部的符号链接原样保留，否则签名会失效）
//   Applications -> /Applications 方便拖拽安装
//   .background/background.tiff   窗口背景（1x + 2x 两页，见 build/dmg/background.html）
//   .DS_Store                     窗口大小、隐藏工具栏、背景图、图标位置（见 scripts/dmg-dsstore.py）
//   .VolumeIcon.icns              卷图标（桌面 / 访达侧边栏里显示 DeskCode 图标）
//
// .DS_Store 里的背景图“别名”记的是卷名 + 文件编号 + 路径；这里先建 .background（编号 16）再放背景图（编号 17），
// 并把卷创建时间写成和别名里一致的固定值，Finder 就能直接找到背景图。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync, ftruncateSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const LIBDMG = {
  url: 'https://github.com/mozilla/libdmg-hfsplus/archive/d6287b5afc2406b398de42f74eba432f2123b937.tar.gz',
  sha256: 'fa7adfee2029acb511929f30839e7b8811d26ec4582193e794c5f5d4b7f06aa7',
  dir: 'libdmg-hfsplus-d6287b5afc2406b398de42f74eba432f2123b937'
}
export const VOLUME_NAME = 'DeskCode'
// 2026-01-01 00:00:00，自 1904-01-01 起的秒数；必须与 scripts/dmg-dsstore.py 里的 VOLUME_DATE 一致
const VOLUME_DATE_MAC = 3850070400

const which = (bin) => {
  const r = spawnSync('sh', ['-c', `command -v "${bin}"`], { encoding: 'utf8' })
  const p = (r.stdout || '').trim()
  return r.status === 0 && p ? p : ''
}

/** 准备 Linux 上生成 dmg 需要的工具；缺什么就抛出带安装提示的错误 */
export function ensureDmgTools(cacheDir) {
  const mkfs = which('mkfs.hfsplus') || ['/usr/sbin/mkfs.hfsplus', '/sbin/mkfs.hfsplus'].find((p) => existsSync(p)) || ''
  if (!mkfs) throw new Error('缺少 mkfs.hfsplus（Ubuntu / Debian：sudo apt install hfsprogs）')
  const fsck = which('fsck.hfsplus') || ['/usr/sbin/fsck.hfsplus', '/sbin/fsck.hfsplus'].find((p) => existsSync(p)) || ''
  const custom = process.env.DESKCODE_LIBDMG
  if (custom) {
    const hfsplus = [join(custom, 'hfs', 'hfsplus'), join(custom, 'hfsplus')].find((p) => existsSync(p))
    const dmg = [join(custom, 'dmg', 'dmg'), join(custom, 'dmg')].find((p) => existsSync(p) && statSync(p).isFile())
    if (hfsplus && dmg) return { mkfs, fsck, hfsplus, dmg }
    throw new Error(`DESKCODE_LIBDMG=${custom} 里没有找到 hfsplus 和 dmg`)
  }
  const src = join(cacheDir, LIBDMG.dir)
  const build = join(src, 'build')
  const tools = { mkfs, fsck, hfsplus: join(build, 'hfs', 'hfsplus'), dmg: join(build, 'dmg', 'dmg') }
  if (existsSync(tools.hfsplus) && existsSync(tools.dmg)) return tools
  for (const b of ['cmake', 'cc']) if (!which(b)) throw new Error(`缺少 ${b}（Ubuntu：sudo apt install cmake build-essential zlib1g-dev libbz2-dev liblzma-dev libssl-dev）`)
  mkdirSync(cacheDir, { recursive: true })
  const tgz = join(cacheDir, `${LIBDMG.dir}.tar.gz`)
  const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
  if (!existsSync(tgz) || sha(tgz) !== LIBDMG.sha256) {
    const dl = spawnSync('curl', ['-fsSL', '--retry', '3', '-o', tgz, LIBDMG.url], { stdio: 'inherit' })
    if (dl.status !== 0) throw new Error('下载 libdmg-hfsplus 失败')
    if (sha(tgz) !== LIBDMG.sha256) throw new Error('libdmg-hfsplus 压缩包校验不通过')
  }
  rmSync(src, { recursive: true, force: true })
  if (spawnSync('tar', ['-xzf', tgz, '-C', cacheDir], { stdio: 'inherit' }).status !== 0) throw new Error('解压 libdmg-hfsplus 失败')
  const gen = which('ninja') ? ['-G', 'Ninja'] : []
  const cfg = spawnSync('cmake', ['-S', src, '-B', build, '-DCMAKE_BUILD_TYPE=Release', ...gen], { stdio: ['ignore', 'ignore', 'inherit'] })
  if (cfg.status !== 0) throw new Error('配置 libdmg-hfsplus 失败（需要 zlib1g-dev libbz2-dev liblzma-dev libssl-dev）')
  const mk = spawnSync('cmake', ['--build', build, '--target', 'hfsplus', 'dmg-bin'], { stdio: ['ignore', 'ignore', 'inherit'] })
  if (mk.status !== 0 || !existsSync(tools.hfsplus) || !existsSync(tools.dmg)) throw new Error('编译 libdmg-hfsplus 失败')
  return tools
}

/** 列出目录下全部条目（父目录在前），返回相对路径 */
function walk(root) {
  const out = []
  const rec = (abs, rel) => {
    for (const n of readdirSync(abs).sort()) {
      const a = join(abs, n)
      const r = rel ? `${rel}/${n}` : n
      const st = lstatSync(a)
      out.push({ rel: r, abs: a, st })
      if (st.isDirectory()) rec(a, r)
    }
  }
  rec(root, '')
  return out
}

function assets(root, app) {
  const dir = join(root, 'build', 'dmg')
  const preview = app.endsWith('/DeskCodePreview.app')
  const a = preview ? { dsstore: join(dir, 'DS_Store-preview') } : { background: join(dir, 'background.tiff'), dsstore: join(dir, 'DS_Store') }
  for (const [k, p] of Object.entries(a)) if (!existsSync(p)) throw new Error(`缺少 dmg 素材 ${k}：${p}`)
  return { ...a, volume: preview ? 'DeskCodePreview' : VOLUME_NAME }
}

/**
 * 生成 .dmg
 * @param {{ app: string, out: string, root: string, tools?: ReturnType<typeof ensureDmgTools> }} o
 */
export async function buildMacDmg(o) {
  const { app, out, root } = o
  const a = assets(root, app)
  const icns = join(app, 'Contents', 'Resources', 'icon.icns')
  rmSync(out, { force: true })
  if (process.platform === 'darwin') return buildOnMac(o, a, icns)
  const t = o.tools
  // 工作目录放在输出目录旁边：和 .app 在同一个磁盘上，才能用硬链接“复制”，不额外占空间
  const work = mkdtempSync(join(dirname(out), '.dmg-work-'))
  try {
    const stage = join(work, 'stage')
    mkdirSync(stage)
    const appName = app.split(/[\\/]/).pop()
    let cp = spawnSync('cp', ['-al', app, join(stage, appName)], { stdio: ['ignore', 'ignore', 'pipe'] })
    if (cp.status !== 0) cp = spawnSync('cp', ['-a', app, join(stage, appName)], { stdio: ['ignore', 'ignore', 'inherit'] })
    if (cp.status !== 0) throw new Error('复制 .app 到临时目录失败')
    // hfsplus 的 addall 会把符号链接当普通文件 / 目录复制进去，所以先摘掉，写完再单独建成符号链接
    const entries = walk(join(stage, appName))
    const links = entries.filter((e) => e.st.isSymbolicLink()).map((e) => ({ rel: e.rel, target: readlinkSync(e.abs) }))
    for (const l of links) unlinkSync(join(stage, appName, l.rel))
    const files = entries.filter((e) => e.st.isFile())
    const bytes = files.reduce((s, e) => s + Math.ceil(e.st.size / 4096) * 4096, 0)
    // 预留：目录树 + 每个文件的目录项 + 余量
    const size = Math.ceil((bytes * 1.06 + entries.length * 8192 + 48 * 1024 * 1024) / 1048576) * 1048576

    const img = join(work, `${a.volume}.hfs`)
    const fd = openSync(img, 'w')
    ftruncateSync(fd, size)
    closeSync(fd)
    const mk = spawnSync(t.mkfs, ['-v', a.volume, img], { stdio: ['ignore', 'ignore', 'inherit'] })
    if (mk.status !== 0) throw new Error('mkfs.hfsplus 创建卷失败')
    setVolumeCreateDate(img, VOLUME_DATE_MAC)

    const hf = (...args) => {
      const r = spawnSync(t.hfsplus, [img, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
      const msg = `${r.stdout || ''}${r.stderr || ''}`
      const bad = msg.split('\n').filter((x) => !/^(file: |folder: |Setting permissions to |Giving permissions to )/.test(x) && /error|not found|No such file|Not enough arguments|Cannot open|Not a folder/i.test(x))
      if (r.status !== 0 || bad.length) {
        throw new Error(`hfsplus ${args.join(' ')} 失败（退出码 ${r.status}）：${(bad.join('\n') || msg.trim()).slice(-600)}`)
      }
      return r.stdout || ''
    }
    // 顺序很重要：.background（CNID 16）→ background.tiff（CNID 17），与 .DS_Store 里的别名一致
    if (a.background) {
      hf('mkdir', '/.background')
      hf('add', a.background, '/.background/background.tiff')
      hf('chmod', '0755', '/.background')
      hf('chmod', '0644', '/.background/background.tiff')
    }
    hf('add', a.dsstore, '/.DS_Store')
    hf('chmod', '0644', '/.DS_Store')
    if (existsSync(icns)) {
      hf('add', icns, '/.VolumeIcon.icns')
      hf('chmod', '0644', '/.VolumeIcon.icns')
    }
    hf('addall', stage, '/')
    for (const l of links) hf('symlink', `/${appName}/${l.rel}`, l.target)
    hf('symlink', '/Applications', '/Applications')
    if (existsSync(icns)) hf('attr', '/', 'C')
    const top = hf('ls', '/')
    if (!top.includes(appName) || !top.includes('Applications')) throw new Error(`卷内容不完整：\n${top}`)
    if (t.fsck) {
      const ck = spawnSync(t.fsck, ['-f', '-n', img], { encoding: 'utf8' })
      if (ck.status !== 0) throw new Error(`HFS+ 卷检查没有通过：\n${(ck.stdout || '') + (ck.stderr || '')}`)
    }
    const z = spawnSync(t.dmg, ['dmg', '--compression', 'lzma', '--level', '5', '--run-sectors', '2048', img, out], { stdio: ['ignore', 'ignore', 'inherit'] })
    if (z.status !== 0 || !existsSync(out)) throw new Error('dmg 压缩失败')
    return { files: files.length, links: links.length, size: statSync(out).size, image: size }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// HFS+ 卷头在偏移 1024 处：签名 "H+" / "HX"，createDate 在卷头内偏移 16（大端 uint32，1904 纪元）
function setVolumeCreateDate(img, macSeconds) {
  const fd = openSync(img, 'r+')
  try {
    const hdr = Buffer.alloc(32)
    readSync(fd, hdr, 0, 32, 1024)
    const sig = hdr.toString('latin1', 0, 2)
    if (sig !== 'H+' && sig !== 'HX') throw new Error(`不是 HFS+ 卷（签名 ${JSON.stringify(sig)}）`)
    const b = Buffer.alloc(4)
    b.writeUInt32BE(macSeconds >>> 0)
    writeSync(fd, b, 0, 4, 1024 + 16)
  } finally {
    closeSync(fd)
  }
}

// 在 Mac 上直接用系统的 hdiutil（同样的素材和布局）
function buildOnMac(o, a, icns) {
  const { app, out } = o
  const work = mkdtempSync(join(dirname(out), '.dmg-work-'))
  try {
    const stage = join(work, 'stage')
    mkdirSync(a.background ? join(stage, '.background') : stage, { recursive: true })
    const appName = app.split('/').pop()
    if (spawnSync('ditto', [app, join(stage, appName)], { stdio: 'inherit' }).status !== 0) throw new Error('复制 .app 失败')
    if (a.background) copyFileSync(a.background, join(stage, '.background', 'background.tiff'))
    copyFileSync(a.dsstore, join(stage, '.DS_Store'))
    if (existsSync(icns)) copyFileSync(icns, join(stage, '.VolumeIcon.icns'))
    symlinkSync('/Applications', join(stage, 'Applications'))
    const r = spawnSync('hdiutil', ['create', '-volname', a.volume, '-srcfolder', stage, '-fs', 'HFS+', '-format', 'ULMO', '-ov', out], { stdio: 'inherit' })
    if (r.status !== 0 || !existsSync(out)) throw new Error('hdiutil 生成 dmg 失败')
    return { files: walk(stage).filter((e) => e.st.isFile()).length, links: 0, size: statSync(out).size, image: 0 }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// 允许单独运行：node scripts/macdmg.mjs <DeskCode.app> <out.dmg>
if (process.argv[1] && process.argv[1].endsWith('macdmg.mjs') && process.argv.length >= 4) {
  const root = join(dirname(new URL(import.meta.url).pathname), '..')
  const tools = process.platform === 'darwin' ? undefined : ensureDmgTools(join(root, '.cache'))
  const t0 = Date.now()
  const r = await buildMacDmg({ app: process.argv[2], out: process.argv[3], root, tools })
  console.log(`已生成 ${process.argv[3]}：${(r.size / 1048576).toFixed(1)} MB，${r.files} 个文件，${r.links} 个符号链接，用时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`)
}
