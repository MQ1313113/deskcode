'use strict'
const { execFileSync } = require('node:child_process')
const { mkdirSync, readFileSync } = require('node:fs')
const path = require('node:path')
const ROOT = path.resolve(__dirname, '../..')
module.exports = function compileDriver() {
  const output = path.join(ROOT, '.cache', 'pty-native', 'test-driver')
  mkdirSync(output, { recursive: true })
  // TypeScript 7 has a native compiler and no stable transpileModule API.
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--target', 'ES2022', '--module', 'Node16', '--moduleResolution', 'Node16', '--skipLibCheck', '--types', 'node', '--outDir', output, 'src/main/terminalPty.ts'], { cwd: ROOT, stdio: 'pipe' })
  return readFileSync(path.join(output, 'terminalPty.js'), 'utf8')
}
