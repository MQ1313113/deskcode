import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
export const VERSION = PACKAGE.version
assert(/^\d+\.\d+\.\d+$/.test(VERSION), '正式打包只允许无后缀的稳定版本')
export const PE_VERSION = `${VERSION}.0`
export const RELEASE_WORK = `/tmp/dc${VERSION.replaceAll('.', '')}`
export const SOURCE_MARKER = join(RELEASE_WORK, 'source.ready')
export const BUILD_MARKER = join(RELEASE_WORK, 'build.ready')
export const STABLE_OUTPUT = join(ROOT, 'release', 'stable', VERSION)
export const DELIVERY = resolve(ROOT, '..', `deskcode-${VERSION}`)
// 仅复用同版 Linux 工具链和两个完整的 45.5.0 平台缓存时才采用紧凑预算。
// 上版 mac/win staging 各 272/370 MiB，四包共 465 MiB（保留两份），串行解包。
function warmStaging() {
  if (process.platform !== 'linux' || PACKAGE.devDependencies.electron !== '^45.5.0' || !existsSync(join(ROOT,'.cache/classic-wine/drive_c'))) return false
  try {
    const cache = join(homedir(), '.cache/electron')
    const dirs = readdirSync(cache,{withFileTypes:true}).filter(d=>d.isDirectory())
    return [['darwin-arm64',120872990],['win32-x64',158528093]].every(([platform,bytes]) => dirs.some(d=>{
      const name = join(cache,d.name,`electron-v45.5.0-${platform}.zip`)
      return existsSync(name) && statSync(name).size === bytes
    }))
  } catch { return false }
}
export const PACKAGING_FREE_BYTES = (warmStaging() ? 3.75 : 8) * 1024 ** 3
export const VERIFICATION_FREE_BYTES = 3 * 1024 ** 3
