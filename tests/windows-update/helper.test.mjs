import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compileProbe, lockFile, makeFixture, oldProcess, productSnapshot, registryState, waitReady } from './fixtures.mjs'
import { productHelper } from './product-helper.mjs'
import { execute, json, lines, readJSON, removeScratch, repo, scratch, sleep, snapshot, stop, until } from './support.mjs'

if (process.platform !== 'win32') throw new Error('本测试必须在真正 Windows 上运行；Linux 不会模拟 Windows，也不会输出假通过。')
const root = scratch('helper')
const resultDir = resolve(process.env.DC_TEST_REPORT_DIR || join(repo, '.cache/windows-update/results/helper'))
const owned = new Set()
let helper, probe, originalRegistry
const track = (p) => { owned.add(p.child); return p }
const launches = (f) => lines(f.env.DC_TEST_LAUNCHES).map((line) => { const [pid, kind, exe] = line.split('\t'); return { pid: Number(pid), kind, exe } })
function evidence(f, name) {
  mkdirSync(resultDir, { recursive: true })
  for (const [suffix, path] of [['install.log', f.paths.log], ['ready.json', f.paths.ready], ['result.json', f.paths.result], ['launches.tsv', f.env.DC_TEST_LAUNCHES]]) {
    if (existsSync(path)) copyFileSync(path, join(resultDir, `${name}-${suffix}`))
  }
}
async function fixture(name) { const f = makeFixture(root, name, probe); const old = track(await oldProcess(f)); return { f, old } }
async function finish(p, message, timeout = 25_000) {
  await until(() => p.child.exitCode !== null || p.child.signalCode !== null, message, timeout)
  return p.done
}
function preserved(f) {
  assert.deepEqual(snapshot(f.data), f.userData, 'helper 不得覆盖或删除隔离用户任务历史/设置')
  assert.equal(readFileSync(join(f.paths.target, '用户额外数据.txt'), 'utf8'), '不能删除的自定义目录用户数据\n', '自定义安装目录额外用户文件必须保留')
}

before(async () => {
  originalRegistry = await registryState()
  helper = await productHelper(root, process.env.DC_TEST_HELPER)
  probe = await compileProbe(root)
  json(join(resultDir, '受测体.json'), { helper: helper.file, platform: process.platform, arch: process.arch, source: 'src/main/windows-updater/helper.c', dryRun: false })
})
after(async () => {
  for (const child of owned) await stop(child)
  try { if (originalRegistry) assert.deepEqual(await registryState(), originalRegistry, 'ZIP helper 不得创建或修改 HKCU/HKLM 的 DeskCode 安装/卸载登记') }
  finally { removeScratch(root) }
})

test('原父进程保持运行：60 秒真实超时后不改产品文件、不杀父进程、不重启、不误报成功', { timeout: 90_000 }, async () => {
  const { f, old } = await fixture('原父不退出')
  try {
    const kind = await helper.probe(join(f.paths.target, 'DeskCode.exe'), f.env)
    assert.equal(kind.code, 0)
    assert.equal(kind.stdout.trim(), 'portable', '无卸载登记的自定义目录应识别为 ZIP 形态')
    const h = track(helper.launch(f.env, f.paths, old.child))
    await waitReady(f)
    await sleep(800)
    assert.deepEqual(productSnapshot(f.paths.target), f.original, '等待父进程时产品文件必须逐字节不变')
    assert.equal(old.child.exitCode, null)
    const start = Date.now()
    const r = await finish(h, '等待产品真实 60 秒超时', 72_000)
    assert.notEqual(r.code, 0, '超时必须以失败码结束')
    assert.ok(Date.now() - start >= 50_000, '必须运行产品真实等待逻辑，不能改脚本或用假超时')
    assert.equal(old.child.exitCode, null, 'helper 不可强行结束原进程')
    assert.deepEqual(productSnapshot(f.paths.target), f.original, '超时之后也不准继续复制')
    assert.equal(launches(f).filter((x) => x.kind === 'new').length, 0)
    assert.equal(readJSON(f.paths.result).phase, 'failed')
    assert.equal(readJSON(f.paths.result).reason, 'parent-exit-timeout-no-files-changed')
    assert.match(readFileSync(f.paths.log, 'utf8'), /parent-exit-timeout-no-files-changed/)
    assert.doesNotMatch(readFileSync(f.paths.log, 'utf8'), /verified application launched exactly once/)
    preserved(f)
  } finally { evidence(f, '父进程超时'); writeFileSync(f.env.DC_TEST_STOP, 'stop'); await finish(old, '旧探针正常停止') }
})

test('中文空格特殊字符 + 自定义 ZIP 目录：只等原 PID，同名其他进程仍活着；并发 helper 被拒绝；目标新版启动恰好一次', { timeout: 45_000 }, async () => {
  const { f, old } = await fixture('正常更新')
  let unrelated
  try {
    const dir = join(f.paths.base, '其他同名程序')
    mkdirSync(dir, { recursive: true }); copyFileSync(probe, join(dir, 'DeskCode.exe'))
    unrelated = track(execute(join(dir, 'DeskCode.exe'), ['--hold'], { env: { ...f.env, DC_TEST_STOP: join(dir, 'stop'), DC_TEST_LAUNCHES: join(dir, 'launches.tsv') } }))
    await until(() => existsSync(join(dir, 'launches.tsv')), '另一个同名 DeskCode.exe 真实运行')
    const h = track(helper.launch(f.env, f.paths, old.child))
    await waitReady(f)
    const second = { ...f.paths, ready: join(f.paths.base, 'duplicate-ready.json'), result: join(f.paths.base, 'duplicate-result.json') }
    const duplicate = track(helper.launch(f.env, second, old.child))
    assert.notEqual((await finish(duplicate, '并发 helper 拒绝')).code, 0)
    assert.equal(readJSON(second.result).reason, 'update-already-running')
    assert.equal(existsSync(second.ready), false)
    assert.equal(old.child.exitCode, null)
    assert.deepEqual(productSnapshot(f.paths.target), f.original)
    writeFileSync(f.env.DC_TEST_STOP, 'stop')
    assert.equal((await finish(old, '原父正常退出')).code, 0)
    assert.equal((await finish(h, '产品 helper 完成更新')).code, 0)
    await until(() => existsSync(f.env.DC_TEST_STARTED), '目标新版加载本地新版资源并启动')
    await sleep(1200)
    const newer = launches(f).filter((x) => x.kind === 'new')
    assert.equal(newer.length, 1, '只能由 helper 启动一次新版')
    assert.equal(newer[0].exe.toLowerCase(), join(f.paths.target, 'DeskCode.exe').toLowerCase(), '必须从原安装目录重启，不能从解包目录启动')
    assert.equal(readFileSync(f.env.DC_TEST_STARTED, 'utf8').toLowerCase(), join(f.paths.target, 'DeskCode.exe').toLowerCase())
    assert.equal(readFileSync(join(f.paths.target, '版本.txt'), 'utf8'), '新版\n')
    assert.equal(readJSON(f.paths.result).phase, 'installed')
    assert.equal(readJSON(f.paths.result).reason, 'verified-before-restart')
    assert.equal(unrelated.child.exitCode, null, '其他同名 PID 不可被等待、终止或替换')
    assert.match(readFileSync(f.paths.log, 'utf8'), /verified application launched exactly once/)
    preserved(f)
  } finally { evidence(f, '正常唯一重启'); await stop(old.child); await stop(unrelated?.child) }
})

test('父进程正常退出后目标文件遭真实 Windows 独占锁：复制失败回滚已改文件、没有失败重启或成功结果', { timeout: 45_000 }, async () => {
  const { f, old } = await fixture('目标锁失败')
  let lock
  try {
    const h = track(helper.launch(f.env, f.paths, old.child))
    await waitReady(f)
    lock = track(await lockFile(join(f.paths.target, 'zz-lock.bin'), f.paths.base))
    writeFileSync(f.env.DC_TEST_STOP, 'stop')
    await finish(old, '原父正常退出')
    assert.notEqual((await finish(h, '目标锁触发真实更新失败')).code, 0)
    assert.equal(readJSON(f.paths.result).phase, 'failed')
    assert.match(readJSON(f.paths.result).reason, /old-file-locked|replace-file-failed/)
    lock.release(); await finish(lock, '独占锁正常释放')
    assert.deepEqual(productSnapshot(f.paths.target), f.original, '所有已改产品文件必须按逆序恢复旧版')
    assert.equal(launches(f).filter((x) => x.kind === 'new').length, 0)
    assert.match(readFileSync(f.paths.log, 'utf8'), /rolling back changed files/)
    assert.doesNotMatch(readFileSync(f.paths.log, 'utf8'), /verified application launched exactly once/)
    preserved(f)
  } finally { evidence(f, '目标锁回滚'); lock?.release(); await stop(lock?.child); await stop(old.child) }
})

test('文件复制和版本核验成功但 Windows 拒绝启动新版 EXE：最终结果必须失败，日志不假称启动成功', { timeout: 45_000 }, async () => {
  const { f, old } = await fixture('启动失败')
  try {
    // 模拟 release 提供可校验但无法执行的 EXE；不伪造 CreateProcess 返回值。
    writeFileSync(join(f.paths.source, 'DeskCode.exe'), '不是可执行 PE\n')
    const h = track(helper.launch(f.env, f.paths, old.child))
    await waitReady(f)
    writeFileSync(f.env.DC_TEST_STOP, 'stop'); await finish(old, '原父正常退出')
    assert.notEqual((await finish(h, '真实 CreateProcess 启动失败')).code, 0)
    assert.equal(readJSON(f.paths.result).phase, 'failed', '不能残留重启前 installed 结果误报成功')
    assert.equal(readJSON(f.paths.result).reason, 'restart-launch-failed')
    assert.equal(launches(f).filter((x) => x.kind === 'new').length, 0)
    assert.match(readFileSync(f.paths.log, 'utf8'), /restart-launch-failed/)
    assert.doesNotMatch(readFileSync(f.paths.log, 'utf8'), /verified application launched exactly once/)
    preserved(f)
  } finally { evidence(f, '真实启动失败'); await stop(old.child) }
})
