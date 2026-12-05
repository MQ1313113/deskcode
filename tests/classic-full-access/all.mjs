#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const output = mkdtempSync(join(tmpdir(), 'deskcode-permission-regression-'))
// No app build, packaging, official remote CLI/model, user profile or credentials.
const suites = [
  ['full-access-processes', ['node', 'tests/classic-full-access/run.mjs']],
  ['engine-existing', ['node', 'tests/classic-engine/run.mjs']],
  ['transport-existing', ['sh', 'tests/classic-transport/run-fixtures.sh']],
  ['store-directory-existing-and-full-access', ['node', '--test', 'tests/classic-directory-import/store.test.cjs']],
  ['composer-existing', ['node', 'tests/classic-composer/run.mjs']],
  ['full-access-native-component-ui', ['node', 'tests/classic-composer/run.mjs', '--full-access']],
  ['migration-existing', ['node', '--test', 'tests/stable-migration/run.cjs']],
  ['history-discovery-existing', ['node', '--test', 'tests/classic-history-discovery/run.cjs']],
  ['integration-existing', ['node', '--test', 'tests/classic-integration/run.cjs']],
  ['preview-existing', ['node', '--test', 'tests/classic-preview-files/files.test.cjs']],
  ['e2e-harness-existing', ['node', '--test', 'tests/classic-e2e/harness.test.cjs']]
]
const results = []
for (const [name, [command, ...args]] of suites) {
  console.log(`RUN ${name}`)
  const run = spawnSync(command === 'node' ? process.execPath : command, args, { cwd: root, encoding: 'utf8', timeout: 180000 })
  const log = join(output, name + '.log')
  writeFileSync(log, (run.stdout || '') + (run.stderr || '') + (run.error ? '\n' + run.error.stack : ''))
  const passed = run.status === 0 && !run.error
  results.push({ name, passed, status: run.status, signal: run.signal, log })
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name}: ${log}`)
  if (!passed) process.stdout.write(((run.stderr || '') + (run.stdout || '')).slice(-5000))
}
const passed = results.every(r => r.passed)
writeFileSync(join(output, 'summary.json'), JSON.stringify({ passed, generated: new Date().toISOString(), commands: suites, results, excluded: ['release/update suites owned by release work', 'official CLI test owned by coordinator', 'full-production desktop UI owned by coordinator'] }, null, 2) + '\n')
console.log(`SUMMARY ${results.filter(r => r.passed).length}/${results.length} executable suites passed: ${output}`)
if (!passed) process.exitCode = 1
