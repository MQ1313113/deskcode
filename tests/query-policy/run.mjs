import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const dir = dirname(fileURLToPath(import.meta.url))
const root = resolve(dir, '../..')
const temp = mkdtempSync(join(tmpdir(), 'deskcode-policy-tests-build-'))
try {
  const config = join(temp, 'tsconfig.json')
  const build = join(temp, 'build')
  writeFileSync(config, JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'Node16', moduleResolution: 'Node16', strict: true,
      skipLibCheck: true, types: ['node'], typeRoots: [join(root, 'node_modules/@types')],
      rootDir: join(root, 'src/main'), outDir: build
    },
    files: [join(root, 'src/main/queryPolicy.ts')]
  }))
  const compile = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', config], { cwd: root, stdio: 'inherit' })
  if (compile.status !== 0) throw new Error('独立查询策略 TypeScript 编译失败。')
  const run = spawnSync(process.execPath, ['--test', join(dir, 'policy.test.cjs')], {
    cwd: root, stdio: 'inherit', env: { ...process.env, QUERY_POLICY_MODULE: join(build, 'queryPolicy.js') }
  })
  process.exitCode = run.status ?? 1
} finally {
  rmSync(temp, { recursive: true, force: true })
}
