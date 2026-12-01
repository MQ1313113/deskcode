import assert from 'node:assert/strict'
import { test } from 'node:test'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { localRelease } from './local-release.mjs'
import { execute, isolatedEnv, json, lines, ps, readJSON, removeScratch, repo, run, scratch, sleep, stop, until } from './support.mjs'

if (process.platform !== 'win32') throw new Error('Electron 更新回归必须在真实 Windows 上运行。')
const mode = process.env.DC_TEST_INSTALL_KIND || 'portable'
assert.ok(['portable', 'installed'].includes(mode))
if (mode === 'installed') {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', '真实 NSIS 仅允许 GitHub Actions disposable runner，拒绝修改本机登记/快捷方式')
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', '拒绝 self-hosted runner 上的真实 NSIS 回归')
  assert.equal(process.env.DC_TEST_ALLOW_NSIS, '1', '真实 NSIS 必须显式授权')
}
const packaged = resolve(process.env.DC_TEST_PACKAGED_APP || join(repo, '.cache/windows-update/package/win-unpacked'))
const results = resolve(process.env.DC_TEST_REPORT_DIR || join(repo, '.cache/windows-update/results', `electron-${mode}`))
const require = createRequire(import.meta.url)
const GUID = '449b313d-1c20-4c5e-8cdd-2c697cb3c01e'

async function registryAbsent() {
  const r = await ps(`$ErrorActionPreference='Stop'; foreach($path in @('Software\\${GUID}','Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${GUID}')) { $k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path); if($k) { $k.Dispose(); throw 'runner 已有 DeskCode 登记，拒绝碰触' } }`).done
  assert.equal(r.code, 0, r.stderr)
}
async function wrapPackage(asar, runtime, staging, version) {
  rmSync(staging, { recursive: true, force: true }); mkdirSync(staging, { recursive: true })
  asar.extractAll(join(runtime, 'resources', 'app.asar'), staging)
  const pkg = readJSON(join(staging, 'package.json'))
  assert.equal(pkg.name, 'deskcode', '只能测试 DeskCode 产品')
  pkg.deskcodeTestOriginalMain = pkg.main; pkg.main = 'windows-update-bootstrap.cjs'; pkg.version = version
  json(join(staging, 'package.json'), pkg)
  copyFileSync(join(repo, 'tests/windows-update/electron-bootstrap.cjs'), join(staging, 'windows-update-bootstrap.cjs'))
  await asar.createPackageWithOptions(staging, join(runtime, 'resources', 'app.asar'), { unpackDir: 'node_modules' })
  asar.uncacheAll()
}
async function nsis(runtime, version, output) {
  mkdirSync(output, { recursive: true })
  const builder = require.resolve('electron-builder/cli.js')
  await run(process.execPath, [builder, '--win', 'nsis', '--x64', '--prepackaged', runtime, '--publish', 'never',
    `--config.extraMetadata.version=${version}`, `--config.directories.output=${output}`,
    '--config.nsis.artifactName=DeskCode-${version}-win-x64-setup.exe'], { env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' } })
  const file = join(output, `DeskCode-${version}-win-x64-setup.exe`)
  assert.ok(existsSync(file), `真实 NSIS 未生成：${file}`)
  return file
}

test(`真实 Electron ${mode === 'portable' ? 'ZIP' : 'NSIS'}：本地 release → 校验下载 → 用户确认按钮 → 真实退出 → 原目录新版唯一启动 → 历史保留`, { timeout: 900_000 }, async () => {
  assert.ok(existsSync(join(packaged, 'DeskCode.exe')) && existsSync(join(packaged, 'resources', 'app.asar')), '请先准备真实 Windows 打包产物，详见 tests/windows-update/README.md')
  const asar = await import('@electron/asar')
  const root = scratch(`electron-${mode}`)
  const target = join(root, "中文 空格 & (自定义安装) ! % ^ ' [DeskCode]")
  const newRuntime = join(root, '本地新包')
  const oldRuntime = mode === 'installed' ? join(root, '旧安装器输入') : target
  const project = join(root, '隔离项目')
  mkdirSync(project, { recursive: true }); mkdirSync(results, { recursive: true })
  const eventFile = join(root, 'events.jsonl')
  const env = isolatedEnv(root, { DC_TEST_ELECTRON_EVENTS: eventFile, DC_NO_OPEN_LOG: '1' })
  const data = join(env.DESKCODE_USERDATA, 'data')
  mkdirSync(data, { recursive: true })
  const history = { 'fixture-history': { id: 'fixture-history', title: '中文任务历史保留', cwd: project, archived: true, createdAt: 123, updatedAt: 456, permissionMode: 'default', source: 'terminal' } }
  json(join(data, 'tasks.json'), history)
  json(join(data, 'settings.json'), { autoCheckUpdate: false, updateMode: 'manual', updateRepo: 'MQ1313113/deskcode', updateAutoMirror: false, updateTokenEnc: '', notifyOS: false, notifySound: false, proxy: '', servicesOnQuit: 'keep', theme: 'dark' })
  writeFileSync(join(env.DESKCODE_USERDATA, '不能删除.txt'), '隔离用户文件\n')
  let server, old, uninstaller, installedAttempted = false
  const events = () => lines(eventFile).map((s) => JSON.parse(s))
  try {
    console.log(`准备真实 ${mode} 测试包（仅临时副本，主进程为当前产品 build）`)
    cpSync(packaged, oldRuntime, { recursive: true }); cpSync(packaged, newRuntime, { recursive: true })
    await wrapPackage(asar, oldRuntime, join(root, 'asar-old'), '0.3.5')
    await wrapPackage(asar, newRuntime, join(root, 'asar-new'), '0.3.6')
    const extra = join(target, '自定义目录用户文件.txt')
    let download, asset, initialInstaller
    if (mode === 'portable') {
      download = join(root, 'DeskCode-0.3.6-win-x64.zip'); asset = 'DeskCode-0.3.6-win-x64.zip'
      // 测试包使用相同 Electron runtime，只需替换 exe + 实际主程序 ASAR；DLL/用户文件原地保留。
      // 受测产品仍执行真实下载、ZIP 解压、native 文件替换和重启，不使用 dry-run。
      const payload = join(root, 'ZIP 输入'); mkdirSync(join(payload, 'resources'), { recursive: true })
      copyFileSync(join(newRuntime, 'DeskCode.exe'), join(payload, 'DeskCode.exe'))
      copyFileSync(join(newRuntime, 'resources', 'app.asar'), join(payload, 'resources', 'app.asar'))
      cpSync(join(newRuntime, 'resources', 'app.asar.unpacked'), join(payload, 'resources', 'app.asar.unpacked'), { recursive: true })
      await run('tar.exe', ['-a', '-cf', download, '-C', payload, '.'])
      writeFileSync(extra, '原安装目录额外用户文件\n')
    } else {
      await registryAbsent()
      initialInstaller = await nsis(oldRuntime, '0.3.5', join(root, 'NSIS old'))
      download = await nsis(newRuntime, '0.3.6', join(root, 'NSIS new')); asset = 'DeskCode-0.3.6-win-x64-setup.exe'
    }
    server = await localRelease(download, asset)
    Object.assign(env, { DC_TEST_RELEASE_BASE: server.base, DESKCODE_UPDATE_API: server.base, DESKCODE_UPDATE_WEB: server.base, DESKCODE_UPDATE_RAW: server.base, DESKCODE_UPDATE_MIRRORS: `${server.base}/mirror/` })
    if (mode === 'installed') {
      installedAttempted = true
      // NSIS /D= 必须最后且不引用；Start-Process 传 raw Arguments，不经过 cmd。
      const initial = await ps(`$ErrorActionPreference='Stop'; $p=Start-Process -FilePath $env:DC_TEST_INITIAL_INSTALLER -ArgumentList ('/S --updated --keep-shortcuts /D=' + $env:DC_TEST_INSTALL_TARGET) -Wait -PassThru; exit $p.ExitCode`, { ...env, DC_TEST_INITIAL_INSTALLER: initialInstaller, DC_TEST_INSTALL_TARGET: target }).done
      assert.equal(initial.code, 0, `旧 NSIS fixture 安装失败：${initial.stderr}`)
      await until(() => existsSync(join(target, 'Uninstall DeskCode.exe')) && existsSync(join(target, 'DeskCode.exe')), '真实旧 NSIS 安装到中文特殊字符自定义目录', 60_000)
      writeFileSync(extra, '原安装目录额外用户文件\n')
      uninstaller = join(target, 'Uninstall DeskCode.exe')
      assert.equal(events().length, 0, '静默 fixture 安装器不应自启应用，否则会与 helper 唯一重启冲突')
    }
    old = execute(join(target, 'DeskCode.exe'), [], { env })
    await until(() => {
      const failed = events().find((e) => e.event === 'harness-failed' || e.event === 'blocked-external-request')
      if (failed) throw new Error(JSON.stringify(failed))
      return events().find((e) => e.event === 'new-version-ready')
    }, '真实 Electron 新版主进程在原目录启动', 180_000)
    await until(() => old.child.exitCode !== null || old.child.signalCode !== null, '产品真实退出旧 Electron', 30_000)
    assert.equal((await old.done).code, 0, '旧 Electron 必须由产品正常退出')
    await until(() => events().some((e) => e.event === 'test-cleanup-new-version'), '新版真实窗口加载完成并正常收尾')
    await sleep(2000)
    const all = events()
    assert.equal(all.filter((e) => e.event === 'main-started' && e.version === '0.3.5').length, 1)
    const newer = all.filter((e) => e.event === 'main-started' && e.version === '0.3.6')
    assert.equal(newer.length, 1, '真实新版主进程必须只启动一次')
    assert.equal(newer[0].exe.toLowerCase(), join(target, 'DeskCode.exe').toLowerCase(), 'helper 必须重启原自定义安装目录')
    assert.equal(newer[0].packaged, true)
    const waiting = all.find((e) => e.event === 'awaiting-user-confirmation')
    const confirmed = all.find((e) => e.event === 'confirm-clicked')
    const quit = all.find((e) => e.event === 'will-quit' && e.version === '0.3.5')
    assert.ok(waiting && confirmed && quit && waiting.ts <= confirmed.ts && confirmed.ts <= quit.ts && quit.ts <= newer[0].ts, '必须在用户确认后真实退出，之后才启动新版')
    assert.equal(all.some((e) => ['blocked-external-request', 'harness-failed'].includes(e.event)), false, '测试包不得实际访问外部网络')
    assert.ok(server.requests.some((r) => r.path === '/repos/MQ1313113/deskcode/releases/latest'))
    assert.ok(server.requests.some((r) => r.range), '产品下载器必须真实发出分段 Range 请求')
    assert.equal(server.requests.some((r) => r.authorization), false, '所有更新命令和测试请求不使用 Token')
    assert.deepEqual(readJSON(join(data, 'tasks.json')), history, '实际主进程退出/重启后任务历史仍保留')
    assert.equal(readJSON(join(data, 'settings.json')).theme, 'dark')
    assert.equal(readJSON(join(data, 'settings.json')).updateTokenEnc, '')
    assert.equal(readFileSync(join(env.DESKCODE_USERDATA, '不能删除.txt'), 'utf8'), '隔离用户文件\n')
    assert.equal(readFileSync(extra, 'utf8'), '原安装目录额外用户文件\n')
    const oplog = lines(join(data, 'oplog.jsonl')).map((s) => JSON.parse(s))
    assert.equal(oplog.filter((e) => e.action === 'update.installed').length, 1, '新版启动核验成功才记录一次更新成功')
    assert.equal(oplog.some((e) => e.action === 'update.install.fail'), false, '正常更新不得误报失败')
    assert.equal(existsSync(join(env.DESKCODE_USERDATA, 'updates', 'pending.json')), false, '成功启动后应清理本次 pending')
    if (mode === 'portable') await registryAbsent()
    console.log(`真实 Electron ${mode} 闭环完成`)
  } finally {
    // 先收集失败证据，再清理仅本测试的 PID/目录。不会按 DeskCode.exe 名称批量终止。
    if (existsSync(eventFile)) copyFileSync(eventFile, join(results, 'electron-events.jsonl'))
    if (server) json(join(results, 'local-requests.json'), server.requests)
    for (const name of ['oplog.jsonl', 'notifications.json', 'tasks.json', 'settings.json']) if (existsSync(join(data, name))) copyFileSync(join(data, name), join(results, name))
    if (existsSync(join(env.DESKCODE_USERDATA, 'updates', 'install.log'))) copyFileSync(join(env.DESKCODE_USERDATA, 'updates', 'install.log'), join(results, 'install.log'))
    await stop(old?.child)
    for (const e of events().filter((e) => e.event === 'main-started')) {
      // PID 来自本测试临时包报告，目标路径必须仍限定在 root 内。
      if (resolve(e.exe).startsWith(resolve(root) + '\\')) {
        // 再校验当前进程的 image path，避免已退出 PID 被系统复用后误杀其他程序。
        await ps(`$p=Get-Process -Id ([int]$env:DC_TEST_OWN_PID) -ErrorAction SilentlyContinue; if($p -and $p.Path -eq $env:DC_TEST_OWN_EXE) { & taskkill.exe /PID $p.Id /T /F | Out-Null }`, { DC_TEST_OWN_PID: String(e.pid), DC_TEST_OWN_EXE: e.exe }).done.catch(() => {})
      }
    }
    if (mode === 'installed' && installedAttempted) {
      uninstaller ||= join(target, 'Uninstall DeskCode.exe')
      if (existsSync(uninstaller)) await execute(uninstaller, ['/S', '--updated'], { env }).done.catch(() => {})
      await sleep(3000)
      // 仅 disposable hosted runner 且开始时不存在登记；失败也清理本次测试创建的 GUID，不影响任何既有应用。
      await ps(`$ErrorActionPreference='Stop'; foreach($path in @('Software\\${GUID}','Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${GUID}')) { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($path,$false) }`).done.catch(() => {})
    }
    if (server) await server.close()
    removeScratch(root)
  }
})
