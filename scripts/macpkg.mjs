// 生成 macOS 安装包（.pkg，产品归档格式），不依赖 Mac 自带的 pkgbuild / productbuild，Linux 上也能用。
//
// .pkg 本质上是一个 xar 归档：
//   Distribution                 安装器的界面与检查（标题、欢迎页、仅限 Apple 芯片、最低系统版本）
//   Resources/<语言>.lproj/      欢迎页 / 完成页
//   DeskCode.pkg/PackageInfo     组件包信息（安装到 /Applications，不允许“搬家”到别处）
//   DeskCode.pkg/Bom             文件清单（由 mkbom 生成）
//   DeskCode.pkg/Payload         gzip 压缩的 cpio(odc) 负载，里面是 DeskCode.app
//   DeskCode.pkg/Scripts         gzip 压缩的 cpio(odc)，里面是 preinstall / postinstall
//
// 安装脚本做的事：安装前先让正在运行的 DeskCode 退出并移除旧版本；安装后清除隔离标记、把应用交给当前登录用户
// （这样以后应用内更新不需要管理员密码），并以当前用户身份自动打开 DeskCode。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createGzip, deflateSync } from 'node:zlib'

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// ---------------- mkbom（生成 Bom 文件清单） ----------------
// Mac 上直接用系统自带的 /usr/bin/mkbom；Linux 上用开源的 bomutils（固定版本 + 校验 sha256），并修两处缺陷：
//   1) 目录遍历会跳过所有以 . 开头的文件（例如 node_modules 里的 .keep / .nycrc），导致 Bom 和 Payload 不一致；
//   2) 符号链接目标里带空格时会被截断（例如 "Versions/Current/Electron Framework"）。
// 另外新版编译器默认开启 _FORTIFY_SOURCE，会把它往变长结构体里 strcpy 的写法误判为溢出，所以编译时关掉。
export const BOMUTILS = {
  url: 'https://github.com/hogliux/bomutils/archive/refs/tags/0.2.tar.gz',
  sha256: 'fb1f4ae37045eaa034ddd921ef6e16fb961e95f0364e5d76c9867bc8b92eb8a4',
  dir: 'bomutils-0.2'
}

function patchFile(file, from, to) {
  const s = readFileSync(file, 'utf8')
  if (s.includes(to)) return
  if (!s.includes(from)) throw new Error(`bomutils 补丁位置没找到：${file}`)
  writeFileSync(file, s.replace(from, to))
}

/** 返回可用的 mkbom 路径；需要时把 bomutils 下载并编译到 cacheDir 下 */
export function ensureMkbom(cacheDir) {
  if (process.platform === 'darwin' && existsSync('/usr/bin/mkbom')) return '/usr/bin/mkbom'
  const src = join(cacheDir, BOMUTILS.dir)
  const bin = join(src, 'build', 'bin', 'mkbom')
  const stamp = join(src, '.deskcode-patched-1')
  if (existsSync(bin) && existsSync(stamp)) return bin
  mkdirSync(cacheDir, { recursive: true })
  const tgz = join(cacheDir, `${BOMUTILS.dir}.tar.gz`)
  const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
  if (!existsSync(tgz) || sha(tgz) !== BOMUTILS.sha256) {
    const dl = spawnSync('curl', ['-fsSL', '--retry', '3', '-o', tgz, BOMUTILS.url], { stdio: 'inherit' })
    if (dl.status !== 0) throw new Error('下载 bomutils 失败')
    if (sha(tgz) !== BOMUTILS.sha256) throw new Error('bomutils 压缩包校验不通过')
  }
  rmSync(src, { recursive: true, force: true })
  if (spawnSync('tar', ['-xzf', tgz, '-C', cacheDir], { stdio: 'inherit' }).status !== 0) throw new Error('解压 bomutils 失败')
  const pn = join(src, 'src', 'printnode.cpp')
  patchFile(pn, '#include <stdlib.h>\n', '#include <stdlib.h>\n#include <string.h>\n')
  patchFile(pn, "if ( dir->d_name[0] != '.' ) {", 'if ( strcmp( dir->d_name, "." ) != 0 && strcmp( dir->d_name, ".." ) != 0 ) {')
  patchFile(
    join(src, 'src', 'mkbom.cpp'),
    '          copy( istream_iterator<string>( item_stream ), istream_iterator<string>(), back_inserter( elements ) );\n',
    '          copy( istream_iterator<string>( item_stream ), istream_iterator<string>(), back_inserter( elements ) );\n' +
      '          { /* DeskCode：符号链接目标按制表符取整段，允许带空格 */ size_t p = 0; int tabs = 0;\n' +
      "            while ( tabs < 4 && ( p = rest.find( '\\t', p ) ) != string::npos ) { ++p; ++tabs; }\n" +
      '            if ( tabs == 4 && elements.size() > 5 ) { elements.resize( 5 ); elements.push_back( rest.substr( p ) ); } }\n'
  )
  const mk = spawnSync('make', ['-C', src, 'CXXFLAGS=-std=c++11 -O2 -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=0'], { stdio: ['ignore', 'ignore', 'inherit'] })
  if (mk.status !== 0 || !existsSync(bin)) throw new Error('编译 bomutils 失败（需要 g++ 和 make）')
  writeFileSync(stamp, new Date().toISOString())
  return bin
}

// ---------------- cpio (odc / "portable ASCII") ----------------
const oct = (n, w) => {
  const s = Math.floor(n).toString(8)
  if (s.length > w) throw new Error(`cpio 字段溢出：${n}`)
  return s.padStart(w, '0')
}
function cpioHeader({ ino, mode, uid, gid, nlink, mtime, name, size }) {
  const nameBuf = Buffer.from(name + '\0', 'utf8')
  const h = '070707' + oct(0, 6) + oct(ino % 0o777777, 6) + oct(mode, 6) + oct(uid, 6) + oct(gid, 6) + oct(nlink, 6) + oct(0, 6) + oct(mtime, 11) + oct(nameBuf.length, 6) + oct(size, 11)
  return Buffer.concat([Buffer.from(h, 'ascii'), nameBuf])
}

/** 按“父目录在前”的顺序列出 root 下的全部条目（相对路径以 ./ 开头，root 自身为 .） */
function walk(root) {
  const out = [{ rel: '.', abs: root }]
  const rec = (absDir, relDir) => {
    for (const n of readdirSync(absDir).sort()) {
      const abs = join(absDir, n)
      const rel = `${relDir}/${n}`
      out.push({ rel, abs })
      const st = lstatSync(abs)
      if (st.isDirectory()) rec(abs, rel)
    }
  }
  rec(root, '.')
  return out
}

async function writeCpioGz(entries, outFile, { uid, gid, modeFor }) {
  const gz = createGzip({ level: 9 })
  const ws = createWriteStream(outFile)
  gz.pipe(ws)
  const put = async (buf) => {
    if (!gz.write(buf)) await once(gz, 'drain')
  }
  let ino = 1
  let files = 0
  let bytes = 0
  for (const e of entries) {
    const st = lstatSync(e.abs)
    const mtime = Math.floor(st.mtimeMs / 1000)
    if (st.isSymbolicLink()) {
      const target = Buffer.from(readlinkSync(e.abs), 'utf8')
      await put(cpioHeader({ ino: ino++, mode: 0o120000 | 0o755, uid, gid, nlink: 1, mtime, name: e.rel, size: target.length }))
      await put(target)
    } else if (st.isDirectory()) {
      await put(cpioHeader({ ino: ino++, mode: 0o040000 | (modeFor ? modeFor(e, st) : st.mode & 0o7777 || 0o755), uid, gid, nlink: 2, mtime, name: e.rel, size: 0 }))
    } else if (st.isFile()) {
      await put(cpioHeader({ ino: ino++, mode: 0o100000 | (modeFor ? modeFor(e, st) : st.mode & 0o7777), uid, gid, nlink: 1, mtime, name: e.rel, size: st.size }))
      for await (const chunk of createReadStream(e.abs, { highWaterMark: 1 << 20 })) await put(chunk)
      bytes += st.size
    } else continue
    files++
  }
  await put(cpioHeader({ ino: 0, mode: 0, uid: 0, gid: 0, nlink: 1, mtime: 0, name: 'TRAILER!!!', size: 0 }))
  gz.end()
  await once(ws, 'finish')
  return { files, bytes }
}

// ---------------- xar ----------------
/**
 * 写出 xar 归档。tree: [{ name, dir: true, children: [...] } | { name, file: 绝对路径, mode }]
 * 数据一律不压缩（Payload / Scripts 自身已是 gzip），校验和用 sha1（Installer 默认支持）。
 */
function writeXar(tree, outFile) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
  let id = 0
  let heapOff = 20 // 堆的前 20 字节是 TOC 的 sha1
  const blobs = []
  const fileXml = (node, depth) => {
    const pad = '  '.repeat(depth)
    const nid = ++id
    if (node.dir) {
      const kids = node.children.map((c) => fileXml(c, depth + 1)).join('')
      return `${pad}<file id="${nid}">\n${pad}  <type>directory</type>\n${pad}  <name>${esc(node.name)}</name>\n${pad}  <mode>0755</mode>\n${pad}  <uid>0</uid>\n${pad}  <gid>0</gid>\n${pad}  <user>root</user>\n${pad}  <group>wheel</group>\n${pad}  <ctime>${now}</ctime>\n${pad}  <mtime>${now}</mtime>\n${pad}  <atime>${now}</atime>\n${kids}${pad}</file>\n`
    }
    const st = statSync(node.file)
    const sha = createHash('sha1')
    const fd = openSync(node.file, 'r')
    try {
      const buf = Buffer.alloc(1 << 20)
      let n
      let pos = 0
      while ((n = readSync(fd, buf, 0, buf.length, pos)) > 0) {
        sha.update(buf.subarray(0, n))
        pos += n
      }
    } finally {
      closeSync(fd)
    }
    const digest = sha.digest('hex')
    const off = heapOff
    heapOff += st.size
    blobs.push(node.file)
    const mode = (node.mode ?? 0o644).toString(8).padStart(4, '0')
    return `${pad}<file id="${nid}">\n${pad}  <type>file</type>\n${pad}  <name>${esc(node.name)}</name>\n${pad}  <mode>${mode}</mode>\n${pad}  <uid>0</uid>\n${pad}  <gid>0</gid>\n${pad}  <user>root</user>\n${pad}  <group>wheel</group>\n${pad}  <ctime>${now}</ctime>\n${pad}  <mtime>${now}</mtime>\n${pad}  <atime>${now}</atime>\n${pad}  <data>\n${pad}    <length>${st.size}</length>\n${pad}    <offset>${off}</offset>\n${pad}    <size>${st.size}</size>\n${pad}    <encoding style="application/octet-stream"/>\n${pad}    <archived-checksum style="sha1">${digest}</archived-checksum>\n${pad}    <extracted-checksum style="sha1">${digest}</extracted-checksum>\n${pad}  </data>\n${pad}</file>\n`
  }
  const body = tree.map((n) => fileXml(n, 2)).join('')
  const toc = `<?xml version="1.0" encoding="UTF-8"?>\n<xar>\n <toc>\n  <checksum style="sha1">\n   <offset>0</offset>\n   <size>20</size>\n  </checksum>\n  <creation-time>${now}</creation-time>\n${body} </toc>\n</xar>\n`
  const tocRaw = Buffer.from(toc, 'utf8')
  const tocZ = deflateSync(tocRaw, { level: 9 })
  const header = Buffer.alloc(28)
  header.writeUInt32BE(0x78617221, 0) // 'xar!'
  header.writeUInt16BE(28, 4)
  header.writeUInt16BE(1, 6)
  header.writeBigUInt64BE(BigInt(tocZ.length), 8)
  header.writeBigUInt64BE(BigInt(tocRaw.length), 16)
  header.writeUInt32BE(1, 24) // sha1
  const tocSha = createHash('sha1').update(tocZ).digest()
  const fd = openSync(outFile, 'w')
  try {
    writeSync(fd, header)
    writeSync(fd, tocZ)
    writeSync(fd, tocSha)
    for (const f of blobs) {
      const rfd = openSync(f, 'r')
      try {
        const buf = Buffer.alloc(1 << 20)
        let n
        let pos = 0
        while ((n = readSync(rfd, buf, 0, buf.length, pos)) > 0) {
          writeSync(fd, buf, 0, n)
          pos += n
        }
      } finally {
        closeSync(rfd)
      }
    }
  } finally {
    closeSync(fd)
  }
}

// ---------------- 安装脚本 / 界面文案 ----------------
const PREINSTALL = `#!/bin/bash
# DeskCode 安装前：如果 DeskCode 正在运行，先让它正常退出；然后移除旧版本，保证是一次干净的安装。
# 你的任务记录、设置都保存在 ~/Library/Application Support/DeskCode，不受影响。
U=$(/usr/bin/stat -f %Su /dev/console 2>/dev/null)
if /usr/bin/pgrep -x DeskCode >/dev/null 2>&1; then
  if [ -n "$U" ] && [ "$U" != "root" ] && [ "$U" != "loginwindow" ]; then
    /bin/launchctl asuser "$(/usr/bin/id -u "$U")" /usr/bin/sudo -u "$U" /usr/bin/osascript -e 'tell application id "com.deskcode.app" to quit' >/dev/null 2>&1
  fi
  for i in $(/usr/bin/seq 1 20); do /usr/bin/pgrep -x DeskCode >/dev/null 2>&1 || break; /bin/sleep 0.5; done
  /usr/bin/pkill -x DeskCode >/dev/null 2>&1
  /bin/sleep 0.5
fi
APP="$3/Applications/DeskCode.app"
[ -d "$APP" ] && /bin/rm -rf "$APP"
exit 0
`

const POSTINSTALL = `#!/bin/bash
# DeskCode 安装后：清除“来自互联网”的隔离标记；把应用交给当前登录用户（以后应用内更新不需要管理员密码）；自动打开 DeskCode。
APP="$3/Applications/DeskCode.app"
[ -d "$APP" ] || APP="/Applications/DeskCode.app"
/usr/bin/xattr -dr com.apple.quarantine "$APP" >/dev/null 2>&1
U=$(/usr/bin/stat -f %Su /dev/console 2>/dev/null)
if [ -n "$U" ] && [ "$U" != "root" ] && [ "$U" != "loginwindow" ]; then
  /usr/sbin/chown -R "$U":staff "$APP" >/dev/null 2>&1
  /bin/launchctl asuser "$(/usr/bin/id -u "$U")" /usr/bin/sudo -u "$U" /usr/bin/open "$APP" >/dev/null 2>&1 &
fi
exit 0
`

const html = (title, body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:-apple-system,"PingFang SC",sans-serif;font-size:13px;line-height:1.7;color:#222}h2{font-size:17px;margin:0 0 10px}p{margin:0 0 8px}code{font-family:Menlo,monospace;font-size:12px}@media(prefers-color-scheme:dark){body{color:#ddd}}</style></head><body><h2>${title}</h2>${body}</body></html>\n`
const installerText = {
  welcome: html('欢迎安装 DeskCode', '<p>DeskCode 是一个本机终端工作台。选择项目文件夹，在独立任务中运行你自己输入的命令。无需账号、模型或 API 密钥。</p><p>安装程序会替换“应用程序”里的旧版，但不删除你的工作文件或旧版应用数据。0.4 起不再展示旧的模型对话。</p><p>仅适用于 M 系列 Mac。</p>'),
  conclusion: html('安装完成', '<p>DeskCode 已安装到“应用程序”。打开后添加项目文件夹，并为项目新建一个终端任务。</p>')
}
const TEXT = { zh_CN: installerText, en: installerText }

function plistValue(plist, key) {
  const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)
  return m ? m[1] : ''
}

/**
 * @param {{ app: string, out: string, mkbom: string, minOS?: string }} o
 *   app：已签名的 DeskCode.app 路径；out：输出的 .pkg 路径；mkbom：mkbom 可执行文件路径
 */
export async function buildMacPkg(o) {
  const plist = readFileSync(join(o.app, 'Contents', 'Info.plist'), 'utf8')
  const bundleId = plistValue(plist, 'CFBundleIdentifier') || 'com.deskcode.app'
  const preview = bundleId === 'com.deskcode.preview'
  if (!preview && bundleId !== 'com.deskcode.app') throw new Error('未知安装器标识，已停止。')
  const appName = preview ? 'DeskCodePreview.app' : 'DeskCode.app'
  const previewIntro = {
    welcome: html('安装 DeskCode 自动对话预览版', '<p>本预览版与正式版可同时保留，使用独立的项目列表与对话记录，不读取正式版设置或历史。</p><p>自动检测已安装的本机 Claude Code；发送需求后由本机 CLI 处理。DeskCode 不捆绑官方命令、不内置模型 SDK，不代管模型或认证凭据。工具授权由你逐次决定，登录通过本机 CLI 的官方原生流程完成。建议在临时项目中试用。</p>'),
    conclusion: html('安装完成', '<p>打开“应用程序”里的 DeskCodePreview，从首页新建对话并描述任务；无需先手工配置命令。请先自行安装 Claude Code，缺少时按界面提示安装后重新检测。需要登录或工具授权时，在对话卡片中明确操作；不会自动登录或重发任务。</p>')
  }
  const scriptsForApp = preview ? {
    pre: `#!/bin/bash\nif /usr/bin/pgrep -x DeskCodePreview >/dev/null 2>&1; then echo '请先退出正在运行的预览版，再试一次。' >&2; exit 1; fi\nexit 0\n`,
    post: POSTINSTALL.replaceAll('DeskCode.app', 'DeskCodePreview.app').replace('  /usr/sbin/chown -R "$U":staff "$APP" >/dev/null 2>&1', '  : # 预览版不支持应用内替换，不更改安装目录所有者')
  } : { pre: PREINSTALL, post: POSTINSTALL }
  const shortVer = plistValue(plist, 'CFBundleShortVersionString')
  const bundleVer = plistValue(plist, 'CFBundleVersion') || shortVer
  if (!shortVer) throw new Error('读不到 Info.plist 里的版本号')
  // 各预览版对外短版本相同；用递增的构建号区别安装器收据，便于直接覆盖旧预览。
  const receiptVersion = preview ? bundleVer : shortVer
  const pkgId = `${bundleId}.pkg`
  const work = mkdtempSync(join(tmpdir(), 'deskcode-pkg-'))
  try {
    // 负载根目录 = /Applications；只放 DeskCode.app（硬链接/复制都会改变元数据，这里直接用“只含一个条目”的列表）
    const root = join(work, 'root')
    mkdirSync(root)
    const r = spawnSync('cp', ['-a', o.app, join(root, appName)], { stdio: 'inherit' })
    if (r.status !== 0) throw new Error('复制 DeskCode.app 失败')

    const comp = join(work, 'flat', 'DeskCode.pkg')
    mkdirSync(comp, { recursive: true })
    const entries = walk(root)
    // 只改私有的安装负载副本，不跟随 framework 符号链接，不更改系统目录或已签名内容字节。
    // 让目录可遍历、文件可读，并保留原有的可执行类别；BOM 和 CPIO 均来自同一棵树。
    for (const { abs } of entries) {
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) continue
      if (!st.isDirectory() && !st.isFile()) throw new Error(`不支持的 Mac 安装条目：${abs}`)
      chmodSync(abs, st.isDirectory() || (st.mode & 0o111) ? 0o755 : 0o644)
    }
    const { files, bytes } = await writeCpioGz(entries, join(comp, 'Payload'), { uid: 0, gid: 80 })
    const bom = spawnSync(o.mkbom, ['-u', '0', '-g', '80', root, join(comp, 'Bom')], { stdio: 'inherit' })
    if (bom.status !== 0) throw new Error('mkbom 生成 Bom 失败')

    const scripts = join(work, 'scripts')
    mkdirSync(scripts)
    writeFileSync(join(scripts, 'preinstall'), scriptsForApp.pre, { mode: 0o755 })
    writeFileSync(join(scripts, 'postinstall'), scriptsForApp.post, { mode: 0o755 })
    await writeCpioGz(walk(scripts), join(comp, 'Scripts'), { uid: 0, gid: 0, modeFor: (e, st) => (st.isDirectory() ? 0o755 : 0o755) })

    const kb = Math.ceil(bytes / 1024) + files * 4
    writeFileSync(
      join(comp, 'PackageInfo'),
      `<?xml version="1.0" encoding="utf-8"?>
<pkg-info overwrite-permissions="true" relocatable="false" identifier="${pkgId}" postinstall-action="none" version="${esc(receiptVersion)}" format-version="2" generator-version="DeskCode-macpkg" install-location="/Applications" auth="root">
    <payload numberOfFiles="${files}" installKBytes="${kb}"/>
    <bundle path="./${appName}" id="${bundleId}" CFBundleShortVersionString="${esc(shortVer)}" CFBundleVersion="${esc(bundleVer)}"/>
    <bundle-version>
        <bundle id="${bundleId}"/>
    </bundle-version>
    <upgrade-bundle>
        <bundle id="${bundleId}"/>
    </upgrade-bundle>
    <update-bundle/>
    <atomic-update-bundle/>
    <strict-identifier>
        <bundle id="${bundleId}"/>
    </strict-identifier>
    <relocate/>
    <scripts>
        <preinstall file="./preinstall"/>
        <postinstall file="./postinstall"/>
    </scripts>
</pkg-info>
`
    )

    const flat = join(work, 'flat')
    writeFileSync(
      join(flat, 'Distribution'),
      `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
    <title>${preview ? 'DeskCode 对话预览版' : 'DeskCode'}</title>
    <welcome file="welcome.html" mime-type="text/html"/>
    <conclusion file="conclusion.html" mime-type="text/html"/>
    <options customize="never" require-scripts="false" hostArchitectures="arm64"/>
    <domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
    <volume-check>
        <allowed-os-versions>
            <os-version min="${o.minOS || plistValue(plist, 'LSMinimumSystemVersion') || '13.0'}"/>
        </allowed-os-versions>
    </volume-check>
    <choices-outline>
        <line choice="default">
            <line choice="${pkgId}"/>
        </line>
    </choices-outline>
    <choice id="default"/>
    <choice id="${pkgId}" visible="false">
        <pkg-ref id="${pkgId}"/>
    </choice>
    <pkg-ref id="${pkgId}" version="${esc(receiptVersion)}" onConclusion="none" installKBytes="${kb}">#DeskCode.pkg</pkg-ref>
    <pkg-ref id="${pkgId}">
        <bundle-version>
            <bundle CFBundleShortVersionString="${esc(shortVer)}" CFBundleVersion="${esc(bundleVer)}" id="${bundleId}" path="${appName}"/>
        </bundle-version>
    </pkg-ref>
</installer-gui-script>
`
    )
    const res = join(flat, 'Resources')
    const langs = []
    for (const [lang, t] of Object.entries(preview ? { zh_CN: previewIntro, en: previewIntro } : TEXT)) {
      const d = join(res, `${lang}.lproj`)
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, 'welcome.html'), t.welcome)
      writeFileSync(join(d, 'conclusion.html'), t.conclusion)
      langs.push({ name: `${lang}.lproj`, dir: true, children: [{ name: 'welcome.html', file: join(d, 'welcome.html') }, { name: 'conclusion.html', file: join(d, 'conclusion.html') }] })
    }
    rmSync(o.out, { force: true })
    writeXar(
      [
        { name: 'Distribution', file: join(flat, 'Distribution') },
        { name: 'Resources', dir: true, children: langs },
        {
          name: 'DeskCode.pkg',
          dir: true,
          children: [
            { name: 'PackageInfo', file: join(comp, 'PackageInfo') },
            { name: 'Bom', file: join(comp, 'Bom') },
            { name: 'Payload', file: join(comp, 'Payload') },
            { name: 'Scripts', file: join(comp, 'Scripts') }
          ]
        }
      ],
      o.out
    )
    return { out: o.out, files, installKBytes: kb, version: shortVer }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// 直接运行：node scripts/macpkg.mjs <DeskCode.app> <输出.pkg> [mkbom]
if (process.argv[1] && process.argv[1].endsWith('macpkg.mjs') && process.argv.length >= 4) {
  const [app, out, mkbomArg] = process.argv.slice(2)
  const mkbom = mkbomArg || ensureMkbom(join(process.cwd(), '.cache'))
  const r = await buildMacPkg({ app, out, mkbom })
  console.log(`✓ ${r.out}（${r.files} 个文件，约 ${(r.installKBytes / 1024).toFixed(0)} MB，v${r.version}）`)
}
