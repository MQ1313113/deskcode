import { baseNameOf, extOf, kindOf, normalize } from './files'

const packages = new Set('zip 7z rar tar tgz tbz2 txz jar war ear whl gem nupkg vsix dmg pkg mpkg exe msi msix msixbundle appx appxbundle deb rpm appimage apk aab ipa hap iso'.split(' '))
const documents = new Set('pdf doc docx docm odt rtf pages ppt pptx ppsx odp key xls xlsx xlsm xlsb ods numbers csv tsv epub mobi'.split(' '))
const skipDirs = /(?:^|\/)(?:node_modules|vendor|__pycache__|coverage|venv|cache|caches|tmp|temp|intermediates|generated|test-results|reports\/tests|resources\/app|[^/]+-unpacked|[^/]+\.app|\.[^/]+)(?:\/|$)/i
const buildDirs = /(?:^|\/)(?:dist|out|build|release|target|artifacts?)(?:\/|$)/i
const exportDirs = /(?:^|\/)(?:exports?|outputs?|deliverables?|docs?|documents|reports?|交付物?|成品|输出|文档|报告)(?:\/|$)/i
const sourceDirs = /(?:^|\/)(?:src|public|assets?|icons?|static|templates?|components?|tests?|fixtures?|examples?|resources|webapp|wwwroot)(?:\/|$)/i

/** 仅分类本任务已有证据的文件，不枚举项目里的存量文件。 */
export function isDeliverable(path: string, cwd: string, shown = false): boolean {
  const name = baseNameOf(path)
  if (!name || /^(?:\.|~\$|~|CLAUDE\.md$|AGENTS\.md$|MEMORY\.md$|LICENSE(?:\.|$)|CHANGELOG(?:\.|$)|CONTRIBUTING(?:\.|$)|CODE_OF_CONDUCT(?:\.|$))/i.test(name)) return false
  const p = normalize(path).replace(/\\/g, '/')
  const base = normalize(cwd).replace(/\\/g, '/').replace(/\/$/, '') + '/'
  const relative = p.slice(0, base.length).toLowerCase() === base.toLowerCase() ? p.slice(base.length) : name
  const dir = relative.slice(0, relative.lastIndexOf('/') + 1)
  if (skipDirs.test(dir)) return false
  const ext = extOf(name)
  if (packages.has(ext) || /\.tar\.(?:gz|bz2|xz|zst)$/i.test(name)) {
    return !/^(?:original-.*\.jar|.*-(?:javadoc|tests)\.jar|(?:electron|node|chrome|chromedriver|uninstall(?: .*)?)\.exe)$/i.test(name)
  }
  const exported = exportDirs.test(dir)
  if (!shown && !exported && sourceDirs.test(dir)) return false
  if (documents.has(ext)) return true
  if (/^readme(?:\.|$)/i.test(name) && !shown && !exported) return false
  if (/^(?:md|markdown|txt|text|rst|adoc)$/.test(ext)) return !/^(?:debug|stdout|stderr|logs?|error|requirements|cmakelists|manifest|notice|third.party.notices|licenses?)\./i.test(name)
  if (!shown && !exported && buildDirs.test(dir)) return false
  if (ext === 'html' || ext === 'htm') return shown || exported || !/^(?:index|app|main|template|404|500)\.html?$/i.test(name)
  if (['image', 'audio', 'video'].includes(kindOf(name)) || /^(?:psd|ai|tiff?|heic|mkv|avi|srt|vtt)$/.test(ext)) {
    return shown || exported || !/^(?:favicon|logo|icon|splash)(?:[.\-_]|$)/i.test(name)
  }
  return false
}
