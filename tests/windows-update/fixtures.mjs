import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execute, isolatedEnv, json, ps, readJSON, repo, snapshot, until } from './support.mjs'

// 仅生成 release 测试输入，不实现/替代任何产品更新行为。
export function miniAsar(packageJSON) {
  const pkg = Buffer.from(JSON.stringify(packageJSON))
  const header = Buffer.from(JSON.stringify({ files: { 'package.json': { size: pkg.length, offset: '0' } } }))
  const aligned = Math.ceil(header.length / 4) * 4
  const pickle = Buffer.alloc(16 + aligned)
  pickle.writeUInt32LE(4, 0)
  pickle.writeUInt32LE(8 + aligned, 4)
  pickle.writeUInt32LE(4 + aligned, 8)
  pickle.writeUInt32LE(header.length, 12)
  header.copy(pickle, 16)
  return Buffer.concat([pickle, pkg])
}
export async function compileProbe(root) {
  const output = join(root, '夹具', 'DeskCode.exe')
  mkdirSync(join(root, '夹具'), { recursive: true })
  const proc = ps(`$ErrorActionPreference='Stop'; Add-Type -Path $env:DC_TEST_CS -OutputAssembly $env:DC_TEST_EXE -OutputType ConsoleApplication; if (-not (Test-Path -LiteralPath $env:DC_TEST_EXE)) { throw '探针编译未生成文件' }`, { DC_TEST_CS: join(repo, 'tests/windows-update/Probe.cs'), DC_TEST_EXE: output })
  const r = await proc.done
  assert.equal(r.code, 0, `真实 EXE 探针编译失败：${r.stderr}\n${r.stdout}`)
  return output
}
export function makeFixture(root, name, probe) {
  const base = join(root, name)
  const target = join(base, "中文 空格 & (自定义) ! % ^ ' [旧目录]")
  const source = join(base, "中文 新包 & (更新) ! % ^ ' [发布]")
  const job = join(base, '作业结果')
  for (const [dir, version, marker] of [[target, '0.3.5', '旧版\n'], [source, '0.3.6', '新版\n']]) {
    mkdirSync(join(dir, 'resources'), { recursive: true })
    copyFileSync(probe, join(dir, 'DeskCode.exe'))
    writeFileSync(join(dir, 'resources', 'app.asar'), miniAsar({ name: 'deskcode', version }))
    writeFileSync(join(dir, '版本.txt'), marker)
    writeFileSync(join(dir, 'zz-lock.bin'), marker)
  }
  mkdirSync(job, { recursive: true })
  writeFileSync(join(target, '用户额外数据.txt'), '不能删除的自定义目录用户数据\n')
  const env = isolatedEnv(base, {
    DC_TEST_LAUNCHES: join(job, 'launches.tsv'), DC_TEST_STOP: join(job, 'stop'), DC_TEST_STARTED: join(job, 'started')
  })
  const data = join(env.DESKCODE_USERDATA, 'data')
  mkdirSync(data, { recursive: true })
  json(join(data, 'tasks.json'), { 'fixture-task': { title: '中文历史任务', cwd: target, archived: true } })
  json(join(data, 'settings.json'), { autoCheckUpdate: false, updateMode: 'manual', updateAutoMirror: false, notifyOS: false, updateRepo: 'MQ1313113/deskcode', updateTokenEnc: '' })
  const paths = {
    base, target, source, log: join(job, 'install.log'), ready: join(job, 'ready.json'), result: join(job, 'result.json'),
    cancel: join(job, 'cancel'), backup: join(target, '.deskcode-update-test.backup')
  }
  return { env, paths, original: snapshot(target), userData: snapshot(data), data }
}
export async function oldProcess(fixture) {
  const proc = execute(join(fixture.paths.target, 'DeskCode.exe'), ['--hold'], { env: fixture.env })
  await until(() => existsSync(fixture.env.DC_TEST_LAUNCHES), '旧应用探针真实启动')
  assert.equal(proc.child.exitCode, null, '旧进程必须保持运行')
  return proc
}
export function productSnapshot(target) {
  const all = snapshot(target)
  return Object.fromEntries(Object.entries(all).filter(([p]) => !p.startsWith('.deskcode-update-')))
}
export async function waitReady(fixture) {
  const result = await until(() => {
    if (existsSync(fixture.paths.result) && readJSON(fixture.paths.result).phase === 'failed') throw new Error(`helper 就绪失败：${JSON.stringify(readJSON(fixture.paths.result))}`)
    return existsSync(fixture.paths.ready) && readJSON(fixture.paths.ready)
  }, '实际 helper 获取父进程句柄并确认就绪')
  assert.equal(result.phase, 'ready')
  assert.equal(result.reason, 'parent-handle-acquired')
}
export async function lockFile(file, root) {
  const ready = join(root, 'locked.ready'), release = join(root, 'locked.release')
  const proc = ps(`$ErrorActionPreference='Stop'; $s=[IO.File]::Open($env:DC_TEST_LOCK,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); try { [IO.File]::WriteAllText($env:DC_TEST_LOCK_READY,'ready'); while (-not (Test-Path -LiteralPath $env:DC_TEST_LOCK_RELEASE)) { Start-Sleep -Milliseconds 50 } } finally { $s.Dispose() }`, { DC_TEST_LOCK: file, DC_TEST_LOCK_READY: ready, DC_TEST_LOCK_RELEASE: release })
  await until(() => existsSync(ready), '真实 Windows 独占文件锁')
  return { ...proc, release: () => writeFileSync(release, 'stop') }
}

export async function registryState() {
  const script = `$ErrorActionPreference='Stop'; $out=[ordered]@{}; foreach($hive in @('CurrentUser','LocalMachine')) { $root=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::$hive,[Microsoft.Win32.RegistryView]::Registry64); try { foreach($path in @('Software\\449b313d-1c20-4c5e-8cdd-2c697cb3c01e','Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\449b313d-1c20-4c5e-8cdd-2c697cb3c01e')) { $key=$root.OpenSubKey($path); $v=$null; if($key) { try { $v=[ordered]@{}; foreach($name in ($key.GetValueNames() | Sort-Object)) { $v[$name]=@{value=$key.GetValue($name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); kind=$key.GetValueKind($name).ToString()} } } finally {$key.Dispose()} }; $out[$hive+'\\'+$path]=$v } } finally {$root.Dispose()} }; $out | ConvertTo-Json -Depth 10 -Compress`
  const r = await ps(script).done
  assert.equal(r.code, 0, `只读登记快照失败：${r.stderr}`)
  return JSON.parse(r.stdout.replace(/^\uFEFF/, '').trim())
}
