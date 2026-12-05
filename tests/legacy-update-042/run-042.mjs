import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { githubServer, loadLegacy, sourceManifest, temp, inside, mkdir, json, hash, shaFile, targetVersion } from './harness.mjs'
const JSZip = createRequire(import.meta.url)('jszip')
const ref = '50646345c78edbe7f24b7d503f739ba925018b3a'
const args = process.argv.slice(2)
const opt = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] }
for (const a of args.filter(a => a.startsWith('--'))) assert(['--assets', '--real-only', '--report', '--target-version'].includes(a), `未知参数 ${a}`)
assert(typeof (await import('node:vm')).SourceTextModule === 'function', '请加 --experimental-vm-modules')
const runRoot = path.join(temp, 'runs', `source-042-${Date.now()}-${process.pid}`); mkdir(runRoot)
const reportPath = inside(opt('--report') || path.join(runRoot, 'report.json')); mkdir(path.dirname(reportPath))
const report = { sourceVersion: '0.4.2', targetVersion, source: sourceManifest(ref), startedAt: new Date().toISOString(), nativeInstallationClaim: false, method: 'Exact fixed 0.4.2 git source; packaged=true; only Electron network transport maps fixed production GitHub origins to loopback HTTP; real old Range/SHA256/ZIP logic, helper/OS boundaries isolated', cases: [], assets: [] }
async function fixtureAssets() {
  const mac = new JSZip(), win = new JSZip()
  mac.file('DeskCode.app/Contents/MacOS/DeskCode', '#!/bin/sh\necho fixture\n', { unixPermissions: 0o100755 })
  mac.file('DeskCode.app/Contents/Resources/app.asar', 'fixture asar', { unixPermissions: 0o100644 })
  win.file('DeskCode.exe', 'MZ fixture executable'); win.file('resources/app.asar', 'fixture asar')
  const asset = (name, bytes) => ({ name, bytes, size: bytes.length, sha: hash(bytes) })
  return [asset(`DeskCode-${targetVersion}-mac-arm64.zip`, await mac.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })), asset(`DeskCode-${targetVersion}-win-x64.zip`, await win.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })), asset(`DeskCode-${targetVersion}-win-x64-setup.exe`, Buffer.from('MZ fixture installer')), asset(`DeskCodeClassicPreview-${targetVersion}-mac-arm64.zip`, Buffer.from('wrong product decoy'))]
}
async function realAssets(dir) {
  const root = fs.realpathSync(path.resolve(dir)), text = fs.readFileSync(path.join(root, 'SHA256SUMS.txt'), 'utf8')
  const sums = new Map(text.trim().split(/\r?\n/).map(line => { const m = /^([a-f0-9]{64})  (\S+)$/.exec(line); assert(m, '校验清单必须是标准两空格格式'); return [m[2], m[1]] }))
  const assets = []
  for (const suffix of ['mac-arm64.zip', 'mac-arm64.dmg', 'win-x64.zip', 'win-x64-setup.exe']) {
    const name = `DeskCode-${targetVersion}-${suffix}`, file = path.join(root, name)
    const sha = await shaFile(file); assert.equal(sha, sums.get(name), `真实附件摘要不符 ${name}`)
    assets.push({ name, path: file, size: fs.statSync(file).size, sha })
  }
  assert.equal(sums.size, 4, '只接受当前版本四附件校验清单')
  assets.officialSums = text; report.assets = assets; return assets
}
let failed = 0
async function matrix(label, assets) {
  for (const channel of ['api', 'web429']) for (const form of [{ platform: 'darwin', arch: 'arm64' }, { platform: 'win32', arch: 'x64', kind: 'portable' }, { platform: 'win32', arch: 'x64', kind: 'installed' }]) {
    const suffix = form.platform === 'darwin' ? 'mac-arm64.zip' : form.kind === 'installed' ? 'win-x64-setup.exe' : 'win-x64.zip'
    const name = `${label}-${suffix}-${channel}`, root = path.join(runRoot, name); mkdir(root)
    const result = { name, status: 'running' }; let gh, h
    try {
      gh = await githubServer({ assets, channel, digest: false, officialSums: assets.officialSums })
      h = await loadLegacy({ root, github: gh, sourceRef: ref, version: '0.4.2', ...form }); h.init()
      const selected = assets.find(a => a.name === `DeskCode-${targetVersion}-${suffix}`); assert(selected)
      const available = await h.api.checkForUpdate({ manual: true })
      assert.equal(available.status, 'available', JSON.stringify(available)); assert.equal(available.current, '0.4.2')
      assert.equal(available.canAutoInstall, true); assert.equal(available.info.version, targetVersion); assert.equal(available.info.assetName, selected.name)
      const ready = await h.api.downloadUpdate({ manual: true }); assert.equal(ready.status, 'ready', JSON.stringify(ready))
      assert(h.logs.some(l => l[1] === 'update.download.verified' && l[2].detail.includes('校验通过')))
      assert(gh.requests.some(q => q.range && q.path.endsWith(suffix)))
      assert(!gh.requests.some(q => q.range && (q.path.endsWith('.dmg') || q.path.includes('ClassicPreview'))))
      assert(h.networkBoundaryRemaps.some(x => x.requested.startsWith('https://api.github.com/')), '必须记录生产固定 API 地址映射')
      result.status = 'passed'; result.selected = { name: selected.name, sha256: selected.sha, size: selected.size }
      console.log(`PASS ${name}`)
    } catch (e) { failed++; result.status = 'failed'; result.error = e.stack || String(e); console.error(`FAIL ${name}\n${result.error}`) }
    finally {
      if (h) { result.transitions = h.events.filter(e => e.channel === 'update:state').map(e => e.payload.status); result.networkBoundaryRemaps = h.networkBoundaryRemaps; result.logs = h.logs; await h.close() }
      if (gh) { result.requests = gh.requests; await gh.close() }
      report.cases.push(result); json(reportPath, report); fs.rmSync(root, { recursive: true, force: true })
    }
  }
}
if (!args.includes('--real-only')) await matrix('fixture-source-042', await fixtureAssets())
if (opt('--assets')) { try { await matrix('real-source-042', await realAssets(opt('--assets'))) } catch (e) { failed++; report.assetInputError = e.stack || String(e) } }
else assert(!args.includes('--real-only'), '--real-only 必须指定 --assets')
report.finishedAt = new Date().toISOString(); report.summary = { passed: report.cases.filter(c => c.status === 'passed').length, failed, total: report.cases.length }
json(reportPath, report); console.log(JSON.stringify(report.summary)); console.log(`REPORT ${reportPath}`); process.exitCode = failed ? 1 : 0
