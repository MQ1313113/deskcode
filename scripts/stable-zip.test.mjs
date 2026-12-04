import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
test('最终 ZIP 接受 Unix 模式与链接，拒绝缺少链接、可写权限与路径穿越', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stable-zip-unit-'))
  try {
    const path = join(dir, 'fixture.zip'), verifier = join(root, 'scripts/verify-stable-zip.py')
    const code = `import sys,zipfile,stat
out,kind=sys.argv[1:]
with zipfile.ZipFile(out,'w') as z:
 def add(name,mode,data):
  i=zipfile.ZipInfo(name);i.create_system=3;i.external_attr=mode<<16;z.writestr(i,data)
 add('DeskCode.app/',stat.S_IFDIR|0o755,b'')
 add('DeskCode.app/Contents/MacOS/DeskCode',stat.S_IFREG|(0o777 if kind=='writable' else 0o755),b'fixture')
 if kind!='missinglink':add('DeskCode.app/link',stat.S_IFLNK|0o777,b'Contents/MacOS/DeskCode')
 if kind=='traversal':add('../escape',stat.S_IFREG|0o644,b'bad')
`
    for (const kind of ['valid', 'missinglink', 'writable', 'traversal']) {
      execFileSync('python3', ['-c', code, path, kind])
      const result = spawnSync('python3', [verifier, path, 'mac'])
      assert.equal(result.status === 0, kind === 'valid', kind)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
