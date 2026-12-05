'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const repo = path.resolve(__dirname, '../..')

test('真实 Electron：0.3.7/0.4.0/0.4.2 正式包的默认数据身份精确为 DeskCode', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-old-identity-'))
  try {
    for (const [tag, ref] of [['v0.3.7', 'v0.3.7'], ['v0.4.0', 'v0.4.0'], ['0.4.2-source', '50646345c78edbe7f24b7d503f739ba925018b3a']]) {
      const pkg = JSON.parse(execFileSync('git', ['show', `${ref}:package.json`], { cwd: repo, encoding: 'utf8' }))
      assert.equal(pkg.productName, 'DeskCode'); assert.equal(pkg.name, 'deskcode'); assert.equal(pkg.build.appId, 'com.deskcode.app')
      pkg.main = 'probe.cjs'
      const dir = path.join(temp, tag); fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg))
      fs.writeFileSync(path.join(dir, 'probe.cjs'), `const {app}=require('electron'); const before={name:app.getName(),userData:app.getPath('userData')}; app.setName('DeskCode'); console.log('IDENTITY '+JSON.stringify({before,after:{name:app.getName(),userData:app.getPath('userData')},appData:app.getPath('appData')})); app.exit(0);\n`)
      const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.DESKCODE_USERDATA
      const out = execFileSync(path.join(repo, 'node_modules/.bin/electron'), ['--no-sandbox', dir], { cwd: repo, encoding: 'utf8', timeout: 15000, env, stdio: ['ignore', 'pipe', 'pipe'] })
      const line = out.split(/\r?\n/).find(x => x.startsWith('IDENTITY '))
      assert.ok(line, out)
      const result = JSON.parse(line.slice(9))
      assert.equal(result.before.name, 'DeskCode'); assert.equal(result.after.name, 'DeskCode')
      assert.equal(result.before.userData, path.join(result.appData, 'DeskCode'))
      assert.equal(result.after.userData, result.before.userData)
      assert.ok(!result.after.userData.includes('ClassicPreview'))
      console.log(tag + ': ' + result.after.userData)
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})
