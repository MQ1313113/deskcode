'use strict'
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const root = path.resolve(__dirname, '../..')
const output = path.join(root, '.cache/claude-workbench-unit')
execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--target', 'ES2022', '--module', 'Node16', '--moduleResolution', 'Node16', '--skipLibCheck', '--strict', '--types', 'node', '--outDir', output, 'src/main/workbench.ts'], { cwd: root, stdio: 'pipe' })
module.exports = output
