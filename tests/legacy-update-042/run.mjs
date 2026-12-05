import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { githubServer, loadLegacy, sourceManifest, zipContract040, temp, inside, mkdir, json, hash, shaFile, sleep, targetVersion } from './harness.mjs'

const require = createRequire(import.meta.url)
const JSZip = require('jszip')
const args = process.argv.slice(2)
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] }
for (const a of args.filter((s) => s.startsWith('--'))) assert(['--assets', '--real-only', '--keep', '--report', '--target-version'].includes(a), `未知参数 ${a}`)
assert(typeof (await import('node:vm')).SourceTextModule === 'function', '请使用 node --experimental-vm-modules tests/legacy-update-042/run.mjs')
const runId = new Date().toISOString().replace(/[:.]/g, '-') + `-${process.pid}`
const runRoot = path.join(temp, 'runs', runId); mkdir(runRoot)
const reportPath = inside(opt('--report') || path.join(runRoot, 'report.json'))
mkdir(path.dirname(reportPath))
const report = { targetVersion, startedAt: new Date().toISOString(), source: sourceManifest(), host: { platform: process.platform, node: process.version }, method: 'Exact git-show old updater/download source, native TypeScript transform and VM module linker; mocked Electron/OS boundaries, real HTTP/Range/SHA256/ZIP and original macScript executed on Linux', nativeInstallationClaim: false, assets: [], cases: [] }
const contract040 = await zipContract040()
report.zipContract040 = contract040.manifest
json(path.join(runRoot, 'source-manifest.json'), report.source)
let failures = 0
let sequence = 0

async function fixtureAssets({ badLayout = false, nonExecutable = false } = {}) {
  const mac = new JSZip()
  const app = badLayout ? 'WrongName.app' : 'DeskCode.app'
  mac.file(`${app}/Contents/MacOS/DeskCode`, `#!/bin/sh\necho "NEW ${targetVersion}"\n`, { unixPermissions: nonExecutable ? 0o100644 : 0o100755 })
  mac.file(`${app}/Contents/Info.plist`, `<plist><dict><key>CFBundleShortVersionString</key><string>${targetVersion}</string></dict></plist>`, { unixPermissions: 0o100644 })
  mac.file(`${app}/Contents/Resources/app.asar`, `fixture ${targetVersion} asar`, { unixPermissions: 0o100644 })
  mac.file(`${app}/Contents/Frameworks/Foo.framework/Versions/A/Foo`, 'framework', { unixPermissions: 0o100755 })
  mac.file(`${app}/Contents/Frameworks/Foo.framework/Versions/Current`, 'A', { unixPermissions: 0o120777 })
  mac.file(`${app}/Contents/Frameworks/Foo.framework/Foo`, 'Versions/Current/Foo', { unixPermissions: 0o120777 })
  const win = new JSZip()
  win.file('DeskCode.exe', `MZ fixture executable ${targetVersion}`)
  win.file('resources/app.asar', `fixture Windows app.asar ${targetVersion}`)
  const make = (name, bytes) => ({ name, bytes, size: bytes.length, sha: hash(bytes) })
  return [
    make(`DeskCode-${targetVersion}-mac-arm64.dmg`, Buffer.from('DMG decoy; must never be downloaded')),
    make(`DeskCode-${targetVersion}-mac-x64.zip`, Buffer.from('wrong arch decoy')),
    make(`DeskCode-${targetVersion}-win-arm64-setup.exe`, Buffer.from('wrong arch installer decoy')),
    make(`DeskCode-${targetVersion}-win-x64-setup.exe`, Buffer.from(`MZ fixture NSIS installer ${targetVersion}`)),
    make(`DeskCode-${targetVersion}-win-x64.zip`, await win.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })),
    make(`DeskCode-${targetVersion}-mac-arm64.zip`, await mac.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }))
  ]
}
const fixtures = await fixtureAssets()
const assetFor = (assets, suffix) => {
  const found = assets.filter((a) => a.name.toLowerCase().endsWith(suffix))
  assert.equal(found.length, 1, `需要唯一 ${suffix}，实际 ${found.map((a) => a.name)}`)
  return found[0]
}
const requestIsDownload = (q, suffix) => q.method === 'GET' && q.range && q.path.endsWith(suffix)
async function checkReady(h, selected) {
  const check = await h.api.checkForUpdate({ manual: true })
  assert.equal(check.status, 'available', JSON.stringify(check))
  assert.equal(check.current, '0.3.7')
  assert.equal(check.canAutoInstall, true, JSON.stringify(check))
  assert.equal(check.info.version, targetVersion)
  assert.equal(check.info.assetName, selected.name, '旧版应选中正确平台、架构、安装形态')
  assert(!check.info.notes.includes('安装说明不应'))
  const ready = await h.api.downloadUpdate({ manual: true })
  assert.equal(ready.status, 'ready', JSON.stringify(ready))
  assert(h.logs.some((l) => l[1] === 'update.download.verified' && l[2].detail.includes('校验通过')), '必须记录 SHA-256 校验通过')
  return ready
}

async function runCase(name, config, body) {
  sequence++
  const root = path.join(runRoot, `${String(sequence).padStart(2, '0')}-${name}`)
  mkdir(root)
  let github, h
  const result = { name, root, startedAt: new Date().toISOString(), assertions: [], status: 'running' }
  try {
    github = await githubServer({ assets: fixtures, ...config })
    h = await loadLegacy({ root, github, ...config })
    h.init()
    await body(h, github, result)
    result.status = 'passed'
    console.log(`PASS ${name}`)
  } catch (e) {
    result.status = 'failed'; result.error = e.stack || String(e); failures++
    console.error(`FAIL ${name}\n${result.error}`)
  } finally {
    if (h) {
      result.finalState = h.api.getUpdateState()
      result.transitions = h.events.filter((e) => e.channel === 'update:state').map((e) => e.payload.status)
      result.logs = h.logs; result.execs = h.execs; result.spawns = h.spawns; result.notifications = h.notifications
      if (fs.existsSync(h.shellLog)) result.macShellActions = fs.readFileSync(h.shellLog, 'utf8')
      await h.close()
    }
    if (github) { result.requests = github.requests; await github.close() }
    result.finishedAt = new Date().toISOString()
    report.cases.push(result)
    json(reportPath, report)
    if (!args.includes('--keep')) fs.rmSync(root, { recursive: true, force: true })
  }
}

async function platformReady(name, config, assets = fixtures) {
  const suffix = config.platform === 'win32' ? config.kind === 'installed' ? 'win-x64-setup.exe' : 'win-x64.zip' : 'mac-arm64.zip'
  const selected = assetFor(assets, suffix)
  await runCase(name, { assets, officialSums: assets.officialSums, ...config }, async (h, gh, r) => {
    await checkReady(h, selected)
    assert(gh.requests.some((q) => requestIsDownload(q, suffix)), '实际 Range 下载正确附件')
    assert(!gh.requests.some((q) => q.method === 'GET' && q.range && q.path.endsWith('.dmg')), '绝不下载 DMG')
    const updateDir = path.join(h.userData, 'updates', targetVersion)
    if (config.platform === 'win32') {
      assert(h.execs.filter((e) => e.args[0] === '--probe').length >= 2, 'check/download 都询问旧 helper 的安装形态')
      if (config.kind === 'installed') {
        assert(fs.existsSync(path.join(updateDir, selected.name)), '安装版保留已校验 EXE')
        assert(!h.execs.some((e) => e.file === 'tar.exe'), 'NSIS 安装版不解 ZIP')
      } else {
        assert(fs.existsSync(path.join(updateDir, 'unpacked', 'DeskCode.exe')), '免安装 ZIP 根目录 DeskCode.exe')
        assert(fs.existsSync(path.join(updateDir, 'unpacked', 'resources', 'app.asar')), '免安装版 app.asar 就绪')
        assert(h.execs.some((e) => e.file === 'tar.exe'), '旧版调用 Windows ZIP 解包分支')
      }
    } else {
      const exe = path.join(updateDir, 'unpacked', 'DeskCode.app', 'Contents', 'MacOS', 'DeskCode')
      assert(fs.existsSync(exe), '旧版严格要求 DeskCode.app/Contents/MacOS/DeskCode')
      assert(fs.statSync(exe).mode & 0o111, 'Mac 可执行权限保留')
      assert(h.execs.some((e) => e.file === '/usr/bin/ditto' && e.args[0] === '-x'), 'Mac 走 ZIP 的 ditto 解包分支（Linux 适配）')
    }
    if (config.channel && config.channel !== 'api') {
      assert(gh.requests.some((q) => q.method === 'HEAD' && q.path === '/web/fixture/deskcode/releases/latest'), '回退通道读取最新版本跳转')
      assert(gh.requests.some((q) => q.path.endsWith('SHA256SUMS.txt')), '回退通道直接从官方端 SHA256SUMS 形成附件列表')
      const apiBefore = gh.requests.filter((q) => q.path.startsWith('/api/repos')).length
      const again = await h.api.checkForUpdate({ manual: true })
      assert.equal(again.status, 'ready', '重查相同版本保持 ready')
      if (config.channel === 'web429') assert.equal(gh.requests.filter((q) => q.path.startsWith('/api/repos')).length, apiBefore, '限额恢复前不反复调用 API')
    }
    r.assertions.push(`v0.3.7 -> ${targetVersion} ${suffix} : available -> ready`, 'official SHA-256 accepted', 'no DMG/wrong-arch download')
    r.selected = { name: selected.name, sha256: selected.sha, size: selected.size }
  })
}

async function validate040(name, asset, platform, reject = false) {
  await runCase(name, {}, async (h, gh, r) => {
    // Only this one ZIP buffer is retained for this contract check; no extraction.
    const bytes = asset.bytes || fs.readFileSync(asset.path)
    if (reject) await assert.rejects(() => contract040.validate(bytes, platform), /文件不允许符号链接/)
    else await contract040.validate(bytes, platform)
    r.selected = { name: asset.name, size: asset.size, sha256: asset.sha }
    r.contract040 = { ...contract040.manifest, platform, symlinks: platform === 'darwin', rejectedAsExpected: reject }
    r.assertions.push(reject ? 'exact v0.4.0 validateZip rejects Mac symlink ZIP under Windows policy' : `exact v0.4.0 validateZip accepts ${asset.name} under ${platform} updater limits`)
  })
}

if (!args.includes('--real-only')) {
  await validate040('fixture-v040-contract-mac-zip', assetFor(fixtures, 'mac-arm64.zip'), 'darwin')
  await validate040('fixture-v040-contract-windows-zip', assetFor(fixtures, 'win-x64.zip'), 'win32')
  await validate040('fixture-v040-contract-windows-disallows-symlink', assetFor(fixtures, 'mac-arm64.zip'), 'win32', true)
  for (const channel of ['api', 'web429']) {
    await platformReady(`fixture-mac-arm64-${channel}`, { channel, platform: 'darwin', arch: 'arm64', digest: channel !== 'api' })
    await platformReady(`fixture-windows-portable-${channel}`, { channel, platform: 'win32', arch: 'x64', kind: 'portable' })
    await platformReady(`fixture-windows-installed-${channel}`, { channel, platform: 'win32', arch: 'x64', kind: 'installed' })
  }
  await platformReady('fixture-mac-api-digest', { platform: 'darwin', arch: 'arm64', digest: true })
  await platformReady('fixture-mac-api-503-web-fallback', { platform: 'darwin', arch: 'arm64', channel: 'web503' })
  for (const channel of ['api', 'web429']) {
    await runCase(`ready-040-manual-check-discovers-${targetVersion}-${channel}`, { platform: 'darwin', channel, digest: false }, async (h, gh, r) => {
      const older = fixtures.map((a) => ({ ...a, name: a.name.replace(targetVersion, '0.4.0') }))
      gh.publish('0.4.0', older)
      const oldAvailable = await h.api.checkForUpdate({ manual: true })
      assert.equal(oldAvailable.info.version, '0.4.0')
      const oldReady = await h.api.downloadUpdate({ manual: true })
      assert.equal(oldReady.status, 'ready'); assert.equal(oldReady.info.version, '0.4.0')
      const oldDir = path.join(h.userData, 'updates', '0.4.0')
      assert(fs.existsSync(path.join(oldDir, 'unpacked', 'DeskCode.app')))
      gh.publish(targetVersion, fixtures)
      const before = gh.requests.length
      const background = await h.api.checkForUpdate({ manual: false })
      assert.equal(background.status, 'ready'); assert.equal(background.info.version, '0.4.0')
      assert.equal(gh.requests.length, before, '旧版后台检查不冲掉已 ready 状态')
      const newer = await h.api.checkForUpdate({ manual: true })
      assert.equal(newer.status, 'available', '手动检查应重新发现已发布的较新版本')
      assert.equal(newer.info.version, targetVersion)
      assert.equal(newer.info.assetName, assetFor(fixtures, 'mac-arm64.zip').name)
      const newReady = await h.api.downloadUpdate({ manual: true })
      assert.equal(newReady.status, 'ready'); assert.equal(newReady.info.version, targetVersion)
      assert(!fs.existsSync(oldDir), '新版本下载会清理之前 ready 的 0.4.0 暂存')
      assert.equal(fs.readFileSync(h.execPath, 'utf8'), 'OLD 0.3.7\n', '检查和下载不提前覆盖原应用')
      r.assertions.push(`0.4.0 available -> ready; background check keeps ready; manual check discovers ${targetVersion} available -> ready; old staging removed, installed app untouched`)
    })
  }
  await runCase('official-sums-not-mirrored', { platform: 'darwin', mirror: true, digest: false }, async (h, gh, r) => {
    await checkReady(h, assetFor(fixtures, 'mac-arm64.zip'))
    const sums = gh.requests.filter((q) => q.path.endsWith('/SHA256SUMS.txt'))
    assert(sums.length > 0)
    assert(sums.every((q) => q.path.startsWith('/web/')), 'SHA256SUMS 只能来自官方 GitHub 模拟端，不可经过 mirror')
    assert(gh.requests.some((q) => q.path.startsWith('/mirror/') && q.range), '附件实际经 mirror 下载')
    r.assertions.push('custom mirror asset, direct official SHA256SUMS')
  })
  await runCase('bad-mirror-hash-retry-official', { platform: 'darwin', mirror: true, corruptMirror: true }, async (h, gh, r) => {
    await checkReady(h, assetFor(fixtures, 'mac-arm64.zip'))
    assert(h.logs.some((l) => l[1] === 'update.download.mirror.bad'))
    assert(gh.requests.some((q) => q.path.startsWith('/mirror/') && q.range))
    assert(gh.requests.some((q) => q.path.startsWith('/objects/') && q.range))
    r.assertions.push('bad mirror deleted; direct official redownload reaches ready')
  })
  await runCase('bad-official-hash-rejected', { platform: 'darwin', corruptDirect: true }, async (h, gh, r) => {
    await h.api.checkForUpdate({ manual: true })
    const s = await h.api.downloadUpdate({ manual: true })
    assert.equal(s.status, 'error'); assert.match(s.error, /SHA-256 不一致/)
    assert(!fs.existsSync(path.join(h.userData, 'updates', targetVersion, assetFor(fixtures, 'mac-arm64.zip').name)), '坏文件删除')
    assert.equal(h.execs.length, 0, '哈希失败前不可解包')
    r.assertions.push('SHA mismatch -> error, discarded, no extraction/install')
  })
  await runCase('windows-without-official-sha-blocked', { platform: 'win32', arch: 'x64', kind: 'installed', digest: false, sums: false }, async (h, gh, r) => {
    await h.api.checkForUpdate({ manual: true })
    const s = await h.api.downloadUpdate({ manual: true })
    assert.equal(s.status, 'error'); assert.match(s.error, /官方获取的 SHA-256/)
    assert(!gh.requests.some((q) => q.range), '缺官方校验值时 Windows 不下载')
    r.assertions.push('Windows must have official SHA256 before downloading')
  })
  await runCase('mac-without-sha-bypasses-mirror-legacy-policy', { platform: 'darwin', digest: false, sums: false, mirror: true }, async (h, gh, r) => {
    await h.api.checkForUpdate({ manual: true })
    const s = await h.api.downloadUpdate({ manual: true })
    assert.equal(s.status, 'ready', '忠实记录旧版 Mac 没有 sha 时直连且允许跳过；不虚构强化保护')
    assert(h.logs.some((l) => l[1] === 'update.download.mirror.skip'))
    assert(!gh.requests.some((q) => q.path.startsWith('/mirror/')))
    r.assertions.push('Known legacy Mac policy: missing SHA skips validation, disables mirror, direct download allowed')
  })
  await runCase('windows-blocked-install-not-allowed', { platform: 'win32', arch: 'x64', kind: 'blocked' }, async (h, gh, r) => {
    const s = await h.api.checkForUpdate({ manual: true })
    assert.equal(s.canAutoInstall, false); assert.match(s.manualReason, /系统级安装/)
    assert.equal((await h.api.installUpdate()).ok, false)
    r.assertions.push('blocked kind cannot auto-install')
  })
  await runCase('mac-wrong-app-layout-rejected', { platform: 'darwin', assets: await fixtureAssets({ badLayout: true }) }, async (h, gh, r) => {
    await h.api.checkForUpdate({ manual: true })
    const s = await h.api.downloadUpdate({ manual: true })
    assert.equal(s.status, 'error'); assert.match(s.error, /安装包不完整/)
    r.assertions.push('different .app bundle name cannot become ready')
  })
  await runCase('mac-original-script-wait-replace-restart', { platform: 'darwin' }, async (h, gh, r) => {
    await checkReady(h, assetFor(fixtures, 'mac-arm64.zip'))
    const result = await h.api.installUpdate()
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(h.spawns.length, 1)
    assert.equal(h.spawns[0].env.DC_NEW, path.join(h.userData, 'updates', targetVersion, 'unpacked', 'DeskCode.app'))
    assert.equal(h.spawns[0].env.DC_TARGET, h.target)
    assert(!('DC_NO_OPEN' in h.spawns[0].env), '不是 DRYRUN：原脚本会请求 open，但 open 被安全桩拦截')
    await h.childrenDone()
    assert.match(fs.readFileSync(h.execPath, 'utf8'), new RegExp(`NEW ${targetVersion.replaceAll(".", "\\.")}`))
    assert.equal(fs.readFileSync(path.join(`${h.target}.old`, 'Contents', 'MacOS', 'DeskCode'), 'utf8'), 'OLD 0.3.7\n')
    const current = path.join(h.target, 'Contents', 'Frameworks', 'Foo.framework', 'Versions', 'Current')
    assert(fs.lstatSync(current).isSymbolicLink()); assert.equal(fs.readlinkSync(current), 'A')
    const actions = fs.readFileSync(h.shellLog, 'utf8')
    assert(actions.includes(`xattr:-cr:${h.target}`)); assert(actions.includes(`open:${h.target}`))
    const pending = path.join(h.userData, 'updates', 'pending.json')
    assert.equal(JSON.parse(fs.readFileSync(pending)).to, targetVersion)
    // Start another exact v0.3.7-source updater instance with the new app version:
    // this is the old afterRestartCheck protocol, not a hand-written equivalent.
    const restarted = await loadLegacy({ root: h.root, github: gh, platform: 'darwin', arch: 'arm64', version: targetVersion, existing: true })
    try {
      restarted.init()
      await sleep(30)
      assert(!fs.existsSync(pending), '旧版重启确认删除 pending')
      assert(!fs.existsSync(`${h.target}.old`), '确认成功后清理备份')
      assert(!fs.existsSync(path.join(h.userData, 'updates', targetVersion)), '清理本次更新目录')
      assert(restarted.notifications.some((n) => n.title === `已更新到 v${targetVersion}`))
    } finally { await restarted.close() }
    r.assertions.push('original macScript executed; backup, copy, xattr/open intents; executable and framework symlink preserved; exact afterRestartCheck confirms and cleans')
  })
  await runCase('mac-original-script-rollback-on-nonexecutable', { platform: 'darwin', assets: await fixtureAssets({ nonExecutable: true }) }, async (h, gh, r) => {
    // Old ready gate checks existence only; original script must reject non-x and roll back.
    await h.api.checkForUpdate({ manual: true })
    assert.equal((await h.api.downloadUpdate({ manual: true })).status, 'ready')
    assert.equal((await h.api.installUpdate()).ok, true)
    // Rollback intentionally returns exit 1; inspect instead of childrenDone().
    for (let i = 0; i < 200 && (!fs.existsSync(h.shellLog) || !fs.readFileSync(h.shellLog, 'utf8').includes('open:')); i++) await sleep(10)
    assert.equal(fs.readFileSync(h.execPath, 'utf8'), 'OLD 0.3.7\n')
    assert(fs.readFileSync(h.shellLog, 'utf8').includes(`open:${h.target}`), '回滚后请求打开原应用')
    assert(fs.readFileSync(path.join(h.userData, 'updates', 'install.log'), 'utf8').includes('回滚'))
    r.assertions.push('known ready gate existence-only; original script rejects non-executable and restores old app')
  })
  // Use a real short-lived harmless Linux process for the script kill -0 wait loop.
  const hold = spawn('/bin/sleep', ['60'], { stdio: 'ignore' })
  const stopped = new Promise((resolve) => hold.once('exit', resolve))
  try {
    await runCase('mac-original-script-waits-old-pid', { platform: 'darwin', pid: hold.pid }, async (h, gh, r) => {
      await checkReady(h, assetFor(fixtures, 'mac-arm64.zip'))
      assert.equal((await h.api.installUpdate()).ok, true)
      await sleep(100)
      assert.equal(fs.readFileSync(h.execPath, 'utf8'), 'OLD 0.3.7\n', '父进程存活时不得替换')
      hold.kill()
      await stopped
      await h.childrenDone()
      assert.match(fs.readFileSync(h.execPath, 'utf8'), new RegExp(`NEW ${targetVersion.replaceAll(".", "\\.")}`))
      r.assertions.push('original kill -0 wait loop keeps old target intact until harmless probe process exits')
    })
  } finally { if (hold.exitCode === null) hold.kill(); await stopped }
}

async function realAssets(dir) {
  const root = fs.realpathSync(path.resolve(dir))
  const files = []
  function walk(p, depth = 0) {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      if (e.isDirectory() && depth < 3 && !['node_modules', '.git', 'mac-arm64', 'win-unpacked', 'out'].includes(e.name)) walk(path.join(p, e.name), depth + 1)
      else if (e.isFile() && ((e.name.startsWith(`DeskCode-${targetVersion}-`) && /\.(zip|dmg|exe)$/i.test(e.name)) || e.name === 'SHA256SUMS.txt')) files.push(path.join(p, e.name))
    }
  }
  walk(root)
  const sums = files.filter((f) => path.basename(f) === 'SHA256SUMS.txt')
  assert.equal(sums.length, 1, `需要唯一发布 SHA256SUMS.txt，找到 ${sums.length}，root=${root}`)
  const map = new Map()
  for (const line of fs.readFileSync(sums[0], 'utf8').split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line)
    if (m) map.set(m[2], m[1].toLowerCase())
  }
  const assets = []
  for (const file of files.filter((p) => path.basename(p) !== 'SHA256SUMS.txt')) {
    const name = path.basename(file)
    if (!/(mac-arm64\.(zip|dmg)|win-x64(\.zip|-setup\.exe))$/i.test(name)) continue
    assert(map.has(name), `发布 SHA256SUMS 缺少 ${name}`)
    console.log(`HASH ${name} (streaming)`)
    const actual = await shaFile(file)
    assert.equal(actual, map.get(name), `发布产物 SHA256SUMS 不一致: ${name}`)
    assets.push({ name, path: file, size: fs.statSync(file).size, sha: actual })
  }
  for (const suffix of ['mac-arm64.zip', 'mac-arm64.dmg', 'win-x64.zip', 'win-x64-setup.exe']) assetFor(assets, suffix)
  assert.equal(assets.length, 4, '最终四个包：Mac ZIP/DMG + Windows EXE/ZIP')
  assets.officialSums = fs.readFileSync(sums[0], 'utf8')
  report.checksumFile = { path: sums[0], sha256: await shaFile(sums[0]), size: fs.statSync(sums[0]).size }
  report.assets = assets
  return assets
}
if (opt('--assets')) {
  try {
    const assets = await realAssets(opt('--assets'))
    await validate040('real-v040-contract-mac-zip', assetFor(assets, 'mac-arm64.zip'), 'darwin')
    await validate040('real-v040-contract-windows-zip', assetFor(assets, 'win-x64.zip'), 'win32')
    // Each case closes and removes its extracted tree before the next platform.
    // No parallel extraction; real source assets are opened read-only.
    for (const channel of ['api', 'web429']) {
      await platformReady(`real-mac-arm64-${channel}`, { channel, platform: 'darwin', arch: 'arm64', digest: false }, assets)
      await platformReady(`real-windows-portable-${channel}`, { channel, platform: 'win32', arch: 'x64', kind: 'portable', digest: false }, assets)
      await platformReady(`real-windows-installed-${channel}`, { channel, platform: 'win32', arch: 'x64', kind: 'installed', digest: false }, assets)
    }
  } catch (e) { failures++; report.assetInputError = e.stack || String(e); console.error(report.assetInputError) }
} else assert(!args.includes('--real-only'), '--real-only 必须同时指定 --assets')
report.finishedAt = new Date().toISOString()
report.summary = { passed: report.cases.filter((c) => c.status === 'passed').length, failed: failures, total: report.cases.length }
json(reportPath, report)
console.log(`\n${JSON.stringify(report.summary)}\nREPORT ${reportPath}`)
process.exitCode = failures ? 1 : 0
