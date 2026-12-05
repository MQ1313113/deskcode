#!/usr/bin/env node
import { build } from 'rolldown'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '../..')
const temp = mkdtempSync(join(tmpdir(), 'deskcode-full-access-'))
const names = {
  claude: ['buildSpawnEnv', 'findClaude', 'trustedByClaudeCode'],
  taskdir: ['carryProjectMemory', 'clearMemory', 'copyMemory', 'createTaskDir', 'listMemory', 'memoryZoneOf', 'projectMemoryDir', 'readMemoryFile', 'samePlace', 'taskMemoryDir'],
  notify: ['closeStale', 'notify', 'resolveForTask'],
  files: ['isExistingFile', 'scanChangedFiles'],
  services: ['bgEndForTask', 'bgRunningFor', 'bgUpsert', 'setBgStopper', 'addService', 'findService', 'getLogs', 'isServiceLive', 'listBgTasks', 'listServices', 'restartService', 'startService', 'stopService', 'updateService', 'waitSettled'],
  folders: ['mapMoved', 'movesOf', 'onFolderMoved', 'replacePrefix', 'setTaskDirs', 'syncFolders'],
  oplog: ['oplog', 'summarizeToolInput']
}
const entry = '\0full-access-entry'
try {
  await build({ input: entry, plugins: [{ name: 'offline-full-access',
    resolveId(source, importer) {
      if (source === entry) return source
      if (source === 'electron') return '\0electron'
      if (source === 'node:os') return '\0os'
      if (source.startsWith('@shared/')) return join(root, 'src/shared', source.slice(8) + '.ts')
      if (source === './classicHistory') return '\0history'
      if (importer?.includes('/src/main/') && source.startsWith('./') && Object.hasOwn(names, source.slice(2))) return '\0mock-' + source.slice(2)
    },
    load(id) {
      if (id === entry) return ['engine', 'store', 'classicTransport'].map(n => `export * as ${n} from ${JSON.stringify(join(root, 'src/main', n + '.ts'))};`).join('\n')
      if (id === '\0electron') return `export const app={getPath:()=>process.env.FA_PROFILE};export const safeStorage={isEncryptionAvailable:()=>false};`
      if (id === '\0os') return `export * from 'os';export const homedir=()=>process.env.HOME;`
      if (id === '\0history') return `import {createDeskHistory} from ${JSON.stringify(join(root, 'src/main/classicHistoryStore.ts'))};const his=createDeskHistory(process.env.FA_PROFILE);${['listDeskSessions', 'getDeskSessionInfo', 'getDeskSessionMessages', 'registerDeskSession', 'appendDeskSessionMessage', 'setDeskSessionResumeId', 'relocateDeskSession', 'renameDeskSession', 'deleteDeskSession'].map(n => `export const ${n}=(...a)=>his.${n}(...a);`).join('\n')}`
      if (id.startsWith('\0mock-')) { const key = id.slice(6); return `const m=globalThis.__fullAccess.mods[${JSON.stringify(key)}];${names[key].map(n => `export const ${n}=(...a)=>m.${n}(...a);`).join('\n')}` }
    }
  }], external: [/^node:/, /^os$/], output: { file: join(temp, 'product.cjs'), format: 'cjs' } })
  for (const dir of ['profile', 'home', 'project']) mkdirSync(join(temp, dir))
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(temp, 'home'), USERPROFILE: join(temp, 'home'), CLAUDE_CONFIG_DIR: join(temp, 'home', '.claude'), LANG: 'C.UTF-8', FA_PROFILE: join(temp, 'profile'), FA_PROJECT: join(temp, 'project'), FA_BUILD: join(temp, 'product.cjs'), FA_CLI: join(import.meta.dirname, 'fixture-cli.cjs'), FA_ROOT: temp }
  let failed = false
  for (const phase of ['guards', 'seed', 'restart', 'revoked-restart']) {
    console.log(`\n=== full-access ${phase}: fresh Node process, real disk store + transport ===`)
    const r = spawnSync(process.execPath, [join(import.meta.dirname, 'worker.cjs'), phase], { cwd: join(temp, 'project'), env, encoding: 'utf8', timeout: 45000 })
    process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '')
    if (r.status !== 0) { console.error(r.error || `phase ${phase} exited ${r.status}`); failed = true; if (phase !== 'guards') break }
  }
  if (failed) process.exitCode = 1
} finally { rmSync(temp, { recursive: true, force: true }) }
