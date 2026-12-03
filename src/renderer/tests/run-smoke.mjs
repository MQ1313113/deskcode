import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const temporary = await mkdtemp(resolve(tmpdir(), 'deskcode-renderer-smoke-'))
let extrasExists = true
try { await access(resolve(root, 'src/ExtrasPanel.tsx')) } catch { extrasExists = false }
console.log(`Renderer smoke: temporary build; ExtrasPanel ${extrasExists ? 'real' : 'not ready, virtual test-only stub'}`)
try {
  await build({
    configFile: false, root, base: './', logLevel: 'warn',
    plugins: [react(), ...extrasExists ? [] : [{
      name: 'test-only-extras-stub',
      resolveId(id) { if (id === './ExtrasPanel') return '\0test-extras' },
      load(id) { if (id === '\0test-extras') return `import React from 'react'; export function ExtrasPanel({projectPath,cwd}) { return React.createElement('div',{className:'panel-empty','data-testid':'smoke-extras'},'手动服务 · 文件预览 · 检查更新（隔离测试占位）',React.createElement('small',null,cwd || projectPath || '请选择项目')); }` }
    }]],
    build: { outDir: resolve(temporary, 'renderer'), emptyOutDir: true }
  })
  const electron = resolve(root, '../../node_modules/.bin/electron')
  const child = spawn(electron, [resolve(here, 'electron-smoke.cjs')], {
    stdio: 'inherit', env: { ...process.env, DC_SMOKE_HTML: resolve(temporary, 'renderer/index.html'), DC_SMOKE_EXTRAS_REAL: extrasExists ? '1' : '0' }
  })
  const code = await new Promise(resolve => { child.on('error', error => { console.error(error); resolve(1) }); child.on('exit', code => resolve(code ?? 1)) })
  process.exitCode = code
} finally { await rm(temporary, { recursive: true, force: true }) }
