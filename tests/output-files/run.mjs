// Node 22：node tests/output-files/run.mjs，不启动模型或访问真实项目。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
registerHooks({ resolve(spec, context, next) {
  if (spec.startsWith('.') && !spec.endsWith('.ts') && context.parentURL?.includes('/src/')) return next(spec + '.ts', context)
  return next(spec, context)
} })
const { isDeliverable } = await import('../../src/shared/deliverables.ts')
const { scanChangedFiles } = await import('../../src/main/scanOutputs.ts')
const packages = ['商城源码.ZIP', 'release/商城.dmg', 'release/应用.pkg', 'dist/客户端-setup.exe', 'out/应用.msi', 'build/libs/服务.jar', 'target/应用.war', 'build/outputs/apk/release/应用.apk', 'release/项目.tar.gz']
const docs = ['部署指南.md', '说明.txt', 'docs/接口.pdf', '演示.pptx', '操作手册.docx', '报价.xlsx', '清单.csv', '交付/海报.png', '导出视频.mp4', '报告.html']
test('常见源码包、服务包、客户端安装包与文档支持两种平台路径', () => {
  for (const p of [...packages, ...docs]) {
    assert.ok(isDeliverable('/src/demo/' + p, '/src/demo'), p)
    assert.ok(isDeliverable('C:\\src\\demo\\' + p.replaceAll('/', '\\'), 'c:/src/demo'), p)
  }
})
test('隐藏工程文件、内置资源、代码、日志、自动生成物和临时文件', () => {
  for (const p of ['README.md', 'CLAUDE.md', 'src/入口.ts', 'index.html', 'package.json', 'go.mod', '运行.log', 'a.env', '.env', 'requirements.txt', 'assets/logo.png', 'node_modules/a/demo.pdf', '.git/说明.md', 'release/win-unpacked/内部.exe', 'target/original-demo.jar', 'build/index.html', 'build/static/img.png', '~$报告.docx', 'app.app/Contents/a.zip']) assert.equal(isDeliverable('/demo/' + p, '/demo'), false, p)
  assert.equal(isDeliverable('/demo/index.html', '/demo', true), true)
  assert.equal(isDeliverable('/demo/src/main.ts', '/demo', true), false)
})
test('工作目录实扫：大量源码不挤掉成品；构建目录不收中间文件；不跟随链接', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deskcode-output-'))
  const cwd = join(root, 'demo')
  try {
    const since = Date.now() - 1000
    for (const p of [...packages, ...docs, 'node_modules/依赖.zip', 'build/demo.js', 'release/win-unpacked/demo.exe', 'dist/assets/img.png', '../其他项目/另一个包.zip', ...Array.from({length: 65}, (_, i) => `src/入口${i}.ts`)]) {
      await mkdir(dirname(join(cwd, p)), {recursive: true}); await writeFile(join(cwd, p), '测试')
    }
    if (process.platform !== 'win32') {
      await symlink(join(root, '其他项目'), join(cwd, 'link'))
      await symlink(join(root, '其他项目/另一个包.zip'), join(cwd, 'link.zip'))
    }
    const names = (await scanChangedFiles(cwd, since)).map(p => relative(cwd, p).replaceAll('\\', '/'))
    assert.equal(names.length, 40)
    assert.deepEqual(names.filter(p => !p.startsWith('src/')).sort(), [...packages, ...docs].sort())
    assert.deepEqual(await scanChangedFiles(cwd, Date.now() + 60000), [])
    assert.deepEqual(await scanChangedFiles(cwd, since, {budgetMs: 0}), [])
    assert.equal((await scanChangedFiles(cwd, since, {max: 1})).length, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})
test('不扫描家目录、根目录和空路径', async () => {
  for (const p of [homedir(), '/', '']) assert.deepEqual(await scanChangedFiles(p, 0), [])
})
