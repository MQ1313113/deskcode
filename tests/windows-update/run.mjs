#!/usr/bin/env node
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { productHelper } from './product-helper.mjs'
import { miniAsar } from './fixtures.mjs'
import { localRelease } from './local-release.mjs'
import { execute, removeScratch, repo, scratch } from './support.mjs'

const args = process.argv.slice(2)
const value = (name) => { const i = args.indexOf(name); if (i < 0) return undefined; assert.ok(args[i + 1] && !args[i + 1].startsWith('--'), `${name} 缺少参数`); return args[i + 1] }
const known = new Set(['--help', '--check', '--electron', '--installed', '--helper', '--app', '--report'])
for (let i = 0; i < args.length; i++) { assert.ok(known.has(args[i]), `未知参数：${args[i]}`); if (['--helper', '--app', '--report'].includes(args[i])) i++ }
if (args.includes('--help')) {
  console.log(`Windows 更新回归（不需要 Token，不自动提交或触发 workflow）\n\n默认原生 smoke：node tests/windows-update/run.mjs\n现成真实 helper：node tests/windows-update/run.mjs --helper C:\\path\\helper.exe\n真实 Electron ZIP：node tests/windows-update/run.mjs --electron --app C:\\path\\win-unpacked\n真实 NSIS（仅 GitHub hosted runner 且显式授权）：node tests/windows-update/run.mjs --installed --app C:\\path\\win-unpacked\n跨平台框架自检：node tests/windows-update/run.mjs --check\n可选 --report 输出目录；完整前置和边界见 tests/windows-update/README.md。`)
} else if (args.includes('--check')) {
  const root = scratch('framework-check')
  let server
  try {
    const helper = await productHelper(root, value('--helper'))
    const file = join(root, 'fixture.bin')
    writeFileSync(file, miniAsar({ name: 'deskcode', version: '0.3.6' }))
    server = await localRelease(file)
    const r = await fetch(`${server.base}/repos/MQ1313113/deskcode/releases/latest`)
    const release = await r.json()
    assert.equal(release.assets[0].digest, `sha256:${server.digest}`)
    const chunk = await fetch(release.assets[0].browser_download_url, { headers: { Range: 'bytes=0-3' } })
    assert.equal(chunk.status, 206)
    assert.equal((await chunk.arrayBuffer()).byteLength, 4)
    assert.equal((await fetch(release.assets[0].browser_download_url, { headers: { Authorization: 'test-denied' } })).status, 401)
    console.log(`框架自检通过：真实嵌入 PE 的 SHA/GUI subsystem、本地 release、跳转和 Range。helper=${helper.file}\n这不是 Windows 执行结果；未启动 Windows EXE 或 Electron。`)
  } finally { if (server) await server.close(); removeScratch(root) }
} else {
  assert.equal(process.platform, 'win32', '必须在真正 Windows 上运行。Linux 可用 --check 校验框架，但不能代替 Windows 回归。')
  const kind = args.includes('--installed') ? 'installed' : 'portable'
  const electron = args.includes('--electron') || args.includes('--installed')
  const report = resolve(value('--report') || join(repo, '.cache/windows-update/results', electron ? `electron-${kind}` : 'helper'))
  mkdirSync(report, { recursive: true })
  const log = join(report, 'test-output.txt')
  writeFileSync(log, `真实 Windows 回归：${electron ? `Electron ${kind}` : 'native helper'}\n`)
  const env = { ...process.env, DC_TEST_REPORT_DIR: report, DC_TEST_INSTALL_KIND: kind }
  if (value('--helper')) env.DC_TEST_HELPER = resolve(value('--helper'))
  if (value('--app')) env.DC_TEST_PACKAGED_APP = resolve(value('--app'))
  const file = join(repo, 'tests/windows-update', electron ? 'electron.test.mjs' : 'helper.test.mjs')
  const proc = execute(process.execPath, ['--test', '--test-reporter=spec', '--test-concurrency=1', file], { env })
  for (const [stream, output] of [[proc.child.stdout, process.stdout], [proc.child.stderr, process.stderr]]) stream.on('data', (data) => { output.write(data); appendFileSync(log, data) })
  const result = await proc.done
  process.exitCode = result.code === 0 ? 0 : 1
  console.log(`回归日志：${report}`)
}
