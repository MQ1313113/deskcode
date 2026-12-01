import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execute, repo } from './support.mjs'

export const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
export async function productHelper(root, supplied) {
  const file = supplied ? resolve(supplied) : join(root, '产品 helper', 'DeskCodeUpdater.exe')
  if (!supplied) {
    // 与产品运行时使用同一嵌入 PE；只解析常量数据，不 eval TS、不重写逻辑。
    const resource = readFileSync(join(repo, 'src/main/windows-updater/helper-resource.ts'), 'utf8')
    const base64 = /export const WINDOWS_HELPER_BASE64 = '([A-Za-z0-9+/=]+)'/.exec(resource)?.[1]
    const expected = /export const WINDOWS_HELPER_SHA256 = '([0-9a-f]{64})'/.exec(resource)?.[1]
    assert.ok(base64 && expected, '找不到产品嵌入 helper；请按产品约定生成资源，不能改用测试替代品')
    const bytes = Buffer.from(base64, 'base64')
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, '产品嵌入 helper SHA256 不符')
    mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes)
  }
  assert.ok(existsSync(file), `实际 helper 不存在：${file}`)
  const pe = readFileSync(file)
  assert.equal(pe.subarray(0, 2).toString(), 'MZ', '受测体必须是 Windows 原生 PE')
  const header = pe.readUInt32LE(0x3c)
  assert.equal(pe.subarray(header, header + 4).toString(), 'PE\0\0')
  assert.equal(pe.readUInt16LE(header + 24 + 68), 2, '产品 helper 必须是 GUI subsystem，不弹黑色控制台')
  return {
    file,
    probe(exe, env) { return execute(file, ['--probe', exe], { env }).done },
    launch(env, paths, parent, mode = 'portable', extra = {}) {
      return execute(file, [], { env: {
        ...env,
        DC_MODE: mode, DC_PID: String(parent.pid), DC_PARENT_EXE: join(paths.target, 'DeskCode.exe'),
        DC_SOURCE: paths.source, DC_TARGET: paths.target, DC_LOG: paths.log,
        DC_READY: paths.ready, DC_RESULT: paths.result, DC_CANCEL: paths.cancel,
        DC_BACKUP: paths.backup, DC_VER: '0.3.6', DC_NO_OPEN_LOG: '1',
        DC_EXE_SHA256: mode === 'portable' ? sha256(join(paths.source, 'DeskCode.exe')) : '',
        DC_ASAR_SHA256: mode === 'portable' ? sha256(join(paths.source, 'resources', 'app.asar')) : '',
        ...extra
      } })
    }
  }
}
