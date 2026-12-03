#!/usr/bin/env node
'use strict'
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const asar = require('@electron/asar')
const compileDriver = require('./compile-driver.cjs')
const { ROOT, packTarget } = require('../../build/pty-native.cjs')
;(async () => {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw Error('This smoke harness requires Linux x64; run target-native smoke separately on Mac/Windows')
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-pty-electron-'))
  const resources = path.join(work, 'resources')
  const source = path.join(work, 'app-source')
  fs.mkdirSync(resources, { recursive: true }); fs.mkdirSync(source)
  const cwd = path.join(work, '目录 spaces ; $(touch SHOULD_NOT_EXIST)')
  fs.mkdirSync(cwd)
  const report = path.join(ROOT, '.cache', 'pty-native', 'electron-smoke.json')
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'deskcode-pty-smoke', version: '0.4.0', main: 'electron-suite.cjs' }))
  fs.copyFileSync(path.join(__dirname, 'electron-suite.cjs'), path.join(source, 'electron-suite.cjs'))
  const driver = compileDriver()
  fs.writeFileSync(path.join(source, 'terminalPty.cjs'), driver)
  await asar.createPackage(source, path.join(resources, 'app.asar'))
  await packTarget({ arch: 1, electronPlatformName: 'linux', appOutDir: work })
  const args = [require('electron'), '--no-sandbox', path.join(resources, 'app.asar')]
  const useXvfb = !process.env.DISPLAY
  console.log(`Isolated Electron layout: ${resources}; using ${useXvfb ? 'xvfb-run' : 'DISPLAY'}`)
  const result = spawnSync(useXvfb ? 'xvfb-run' : args.shift(), useXvfb ? ['-a', ...args] : args, {
    cwd: work, encoding: 'utf8', timeout: 60000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, SHELL: '/bin/bash', DESKCODE_PTY_CWD: cwd, DESKCODE_PTY_SENTINEL: '环境继承_OK', DESKCODE_PTY_SMOKE_REPORT: report }
  })
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '')
  if (result.error) throw result.error
  if (result.status !== 0) throw Error(`Electron PTY smoke exited ${result.status}`)
  if (fs.existsSync(path.join(work, 'SHOULD_NOT_EXIST'))) throw Error('cwd was interpreted as a shell command')
  console.log(`Passed. Evidence: ${report}; isolated fixture retained: ${work}`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
