#!/usr/bin/env node
'use strict'
const { mkdirSync, rmSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const { ROOT, prepareTarget } = require('../build/pty-native.cjs')
;(async () => {
  const targets = process.argv.slice(2)
  const report = {}
  for (const target of targets.length ? targets : ['linux-x64', 'darwin-arm64', 'win32-x64']) {
    const prepared = await prepareTarget(target)
    report[target] = prepared.report
    console.log(`PTY ${target}: verified native files, Node-API exports${target === 'darwin-arm64' ? ', helper mode 0755 and embedded SHA256 signature pages' : ''}`)
    rmSync(prepared.wrapper, { recursive: true, force: true })
    rmSync(prepared.platform, { recursive: true, force: true })
  }
  const output = path.join(ROOT, '.cache', 'pty-native', 'verification.json')
  mkdirSync(path.dirname(output), { recursive: true })
  writeFileSync(output, JSON.stringify({ checkedAt: new Date().toISOString(), packages: report }, null, 2) + '\n')
})().catch((error) => { console.error(error); process.exitCode = 1 })
