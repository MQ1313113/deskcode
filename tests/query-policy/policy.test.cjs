const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { classifyQueryTool: classify } = require(process.env.QUERY_POLICY_MODULE)

// 所有真实文件都是本测试自建的合成资料；不读取开发者 / 用户 home 的内容。
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-policy-fixtures-'))
const project = path.join(sandbox, 'project')
const sibling = path.join(sandbox, 'project-other')
const attached = path.join(sandbox, 'attached')
for (const p of [project, sibling, attached, path.join(project, 'src')]) fs.mkdirSync(p, { recursive: true })
const put = (p, text = 'synthetic fixture\n') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p }
const code = put(path.join(project, 'src', 'main.ts'), 'export const value = 1\n')
const outside = put(path.join(sibling, 'outside.ts'))
const attachment = put(path.join(attached, 'note.md'))
put(path.join(attached, 'other.md'))
put(path.join(project, 'changes.diff'), 'diff --git a/main.ts b/main.ts\n')
put(path.join(project, 'application.log'))
put(path.join(project, 'book.ipynb'), '{"cells":[]}')
const scope = () => ({ cwd: project, attached: new Map() })
const read = (p, s = scope(), more = {}) => classify('Read', { file_path: p, ...more }, s)
after(() => fs.rmSync(sandbox, { recursive: true, force: true }))

test('唯一公共接口，完全独立于引擎与 SDK', () => {
  assert.deepEqual(Object.keys(require(process.env.QUERY_POLICY_MODULE)), ['classifyQueryTool'])
})
test('项目普通代码、只读磁盘文件、已有差异文本和日志自动读取', () => {
  for (const p of [code, 'src/main.ts', 'changes.diff', 'application.log']) assert.equal(read(p), 'read')
  fs.chmodSync(code, 0o444)
  try { assert.equal(read(code), 'read') } finally { fs.chmodSync(code, 0o644) }
  assert.equal(classify('NotebookRead', { notebook_path: 'book.ipynb' }, scope()), 'read')
  assert.equal(read('src/../src/main.ts', scope(), { offset: 1, limit: 10, allow_large: false }), 'read')
})
test('路径必须存在且文件/目录类型正确', () => {
  for (const p of ['missing.ts', project, undefined, null, 2, '', 'undefined', 'null']) assert.equal(read(p), 'ask')
  assert.equal(classify('LS', { path: code }, scope()), 'ask')
  assert.equal(classify('Glob', { pattern: '*', path: code }, scope()), 'ask')
})
test('项目边界不能靠字符串前缀、.. 或绝对路径绕过', () => {
  for (const p of [outside, '../project-other/outside.ts', '../../outside.ts']) assert.equal(read(p), 'ask')
  assert.equal(read(code, { cwd: sibling, attached: new Map() }), 'ask')
})
test('明确附加文件仅授权单文件，目录只授权真实边界内', () => {
  assert.equal(read(attachment), 'ask')
  assert.equal(read(attachment, { ...scope(), attached: new Map([[attachment, false]]) }), 'read')
  assert.equal(read(path.join(attached, 'other.md'), { ...scope(), attached: new Map([[attachment, false]]) }), 'ask')
  assert.equal(read(attachment, { ...scope(), attached: new Map([[attached, true]]) }), 'read')
  assert.equal(read(attachment, { ...scope(), extraDir: attached }), 'read')
  assert.equal(read(attachment, { ...scope(), attached: new Map([[attached, false]]) }), 'ask')
  assert.equal(read(attachment, { ...scope(), attached: new Map([[attachment, true]]) }), 'ask')
  assert.equal(read(attachment, { ...scope(), extraDir: attachment }), 'ask')
  assert.equal(read(outside, { ...scope(), attached: new Map([[attached, true]]) }), 'ask')
})
test('外向文件/目录符号链接、悬空链接、循环链接无法授权', { skip: process.platform === 'win32' }, () => {
  const link = path.join(project, 'linked.ts')
  const dirlink = path.join(project, 'linked-dir')
  fs.symlinkSync(outside, link); fs.symlinkSync(sibling, dirlink)
  const dangling = path.join(project, 'dangling'); fs.symlinkSync('missing', dangling)
  const loop = path.join(project, 'loop'); fs.symlinkSync('loop', loop)
  try {
    for (const p of [link, path.join(dirlink, 'outside.ts'), dangling, loop]) assert.equal(read(p), 'ask')
    assert.equal(read(link, { ...scope(), attached: new Map([[outside, false]]) }), 'ask')
    assert.equal(classify('Grep', { pattern: 'fixture', path: project }, scope()), 'ask')
  } finally { for (const p of [link, dirlink, dangling, loop]) fs.unlinkSync(p) }
})
test('内向文件链接可验证读取，但目录递归不猜测链接遍历行为', { skip: process.platform === 'win32' }, () => {
  const link = path.join(project, 'src', 'alias.ts'); fs.symlinkSync(code, link)
  try {
    assert.equal(read(link), 'read')
    assert.equal(classify('Glob', { pattern: '**/*.ts', path: 'src' }, scope()), 'ask')
    assert.equal(classify('Grep', { pattern: 'value', path: 'src' }, scope()), 'ask')
  } finally { fs.unlinkSync(link) }
})
test('硬链接不能被误当作项目独占文件', () => {
  const link = path.join(project, 'hard.ts'); fs.linkSync(outside, link)
  try { assert.equal(read(link), 'ask'); assert.equal(read(link, { ...scope(), attached: new Map([[link, false]]) }), 'ask') }
  finally { fs.unlinkSync(link) }
})
test('敏感文件和目录无论 project/extraDir/attached 均需要询问', () => {
  for (const name of ['.env', '.ENV.production', 'server.pem', 'private.key', '.npmrc', 'id_ed25519', 'credentials.json', 'secrets.yaml']) {
    const p = put(path.join(project, name))
    assert.equal(read(p), 'ask')
    assert.equal(read(p, { ...scope(), attached: new Map([[p, false]]) }), 'ask')
    fs.unlinkSync(p)
  }
  for (const name of ['.ssh', '.aws', '.git', 'Library', 'AppData', '.config']) {
    const dir = path.join(project, name); const p = put(path.join(dir, 'data.txt'))
    assert.equal(read(p), 'ask'); assert.equal(read(p, { ...scope(), extraDir: dir }), 'ask')
    fs.rmSync(dir, { recursive: true })
  }
})
test('正常目录查询和文件 Grep 可无弹窗，默认目录正确', () => {
  for (const mode of ['content', 'files_with_matches', 'count']) {
    assert.equal(classify('Grep', { pattern: 'value', path: 'src', output_mode: mode }, scope()), 'read')
    assert.equal(classify('Grep', { pattern: 'value', path: code, output_mode: mode }, scope()), 'read')
  }
  assert.equal(classify('Glob', { pattern: '**/*.ts', path: 'src' }, scope()), 'read')
  assert.equal(classify('Glob', { pattern: '*.ts' }, { cwd: path.join(project, 'src'), attached: new Map() }), 'read')
  assert.equal(classify('Grep', { pattern: 'value' }, { cwd: path.join(project, 'src'), attached: new Map() }), 'read')
  assert.equal(classify('LS', { path: 'src', ignore: ['*.map'] }, scope()), 'read')
})
test('Glob 明确前缀只检查相关子树，不受无关 .git/秘密影响', () => {
  const secret = put(path.join(project, '.env'))
  put(path.join(project, '.git', 'config'))
  try {
    assert.equal(classify('Glob', { pattern: 'src/**/*.ts' }, scope()), 'read')
    assert.equal(classify('Glob', { pattern: 'src/main.ts' }, scope()), 'read')
    assert.equal(classify('Glob', { pattern: '**/*.ts' }, scope()), 'ask')
    assert.equal(classify('Grep', { pattern: '.', glob: '*.ts' }, scope()), 'ask')
  } finally { fs.unlinkSync(secret); fs.rmSync(path.join(project, '.git'), { recursive: true }) }
})
test('递归内容/文件名/计数查询都不绕过敏感项检查', () => {
  const secret = put(path.join(project, 'src', '.env'))
  try {
    for (const mode of ['content', 'files_with_matches', 'count']) assert.equal(classify('Grep', { pattern: '.', path: 'src', output_mode: mode }, scope()), 'ask')
    assert.equal(classify('Glob', { pattern: '*.ts', path: 'src' }, scope()), 'ask')
    assert.equal(classify('LS', { path: 'src', ignore: ['.env'] }, scope()), 'ask')
    assert.equal(read(code), 'read')
  } finally { fs.unlinkSync(secret) }
})
test('Glob 不能通过绝对模式、..、brace、反斜线、选项参数越界', () => {
  for (const pattern of ['../*', 'src/../../*', outside, '/**', 'C:/*', '~/*', '{src,../sibling}/*', 'src\\*', '--files', '[a-z]*']) {
    assert.equal(classify('Glob', { pattern }, scope()), 'ask')
  }
  for (const p of [null, '', 'undefined', 'null']) assert.equal(classify('Glob', { pattern: '*', path: p }, scope()), 'ask')
})
test('未知/外部/写入/网络/脚本/Git/命令一律 ask，不使用只读前缀', () => {
  for (const tool of ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'TaskOutput', 'Git', 'git', 'mcp__deskcode__git_diff', 'mcp__deskcode__git_log', 'mcp__outside__Read', 'mcp__deskcode__read', 'ReadFile', 'read', ' Read', 'Read ']) {
    for (const command of ['cat src/main.ts', 'git diff', 'git log --oneline', 'git -c diff.external=malicious diff', 'pwd', 'ls', 'Get-Content src/main.ts', 'node -e ""']) {
      assert.equal(classify(tool, { command, file_path: code, path: code, readOnlyHint: true }, scope()), 'ask')
    }
  }
  assert.equal(classify('mcp__deskcode__show_file', { path: code }, scope()), 'ask')
})
test('项目内置服务状态/日志只放行合法契约，不放行生命周期操作', () => {
  assert.equal(classify('mcp__deskcode__service_list', {}, scope()), 'read')
  assert.equal(classify('mcp__deskcode__service_logs', { service: 'api', lines: 50, errors_only: false }, scope()), 'read')
  assert.equal(classify('mcp__deskcode__service_logs', { service: 'api' }, scope()), 'read')
  for (const input of [{}, { service: 'api', lines: 0 }, { service: 'api', lines: 501 }, { service: 'api', cwd: sibling }, { service: 'api', errors_only: 'false' }]) {
    assert.equal(classify('mcp__deskcode__service_logs', input, scope()), 'ask')
  }
  assert.equal(classify('mcp__deskcode__service_list', { project: sibling }, scope()), 'ask')
  for (const op of ['add', 'start', 'stop', 'restart']) assert.equal(classify('mcp__deskcode__service_' + op, { service: 'api' }, scope()), 'ask')
})
test('危险未知参数与畸形输入不被静默丢弃', () => {
  for (const extra of [{ command: 'anything' }, { cwd: sibling }, { file_path: code, path: outside }, { offset: 0 }, { limit: Infinity }, { allow_large: 'true' }, { pages: '--help' }, { [Symbol('extra')]: true }]) {
    assert.equal(read(code, scope(), extra), 'ask')
  }
  for (const input of [null, [], undefined]) assert.equal(classify('Read', input, scope()), 'ask')
  assert.equal(classify('Read', { file_path: code }, { cwd: 'relative', attached: new Map() }), 'ask')
  assert.equal(read(code, { ...scope(), attached: null }), 'ask')
  for (const extra of [{ follow: true }, { output_mode: 'invalid' }, { glob: '../*' }, { type: '--help' }, { '-i': 1 }, { head_limit: -1 }]) assert.equal(classify('Grep', { pattern: '.', path: code, ...extra }, scope()), 'ask')
  assert.equal(classify('Grep', { pattern: '--files', path: code }, scope()), 'ask')
})
test('控制字符明确 deny，URL/UNC/设备/异平台路径不误当本地授权', () => {
  for (const p of ['src/main.ts\0ignored', 'src/main.ts\n', 'src/\tmain.ts']) assert.equal(read(p), 'deny')
  for (const p of ['file://' + code, 'https://example.invalid/x', '\\\\server\\share\\file', '//server/share/file', 'C:\\project\\main.ts', 'C:main.ts', '\\\\?\\C:\\project\\main.ts']) assert.equal(read(p), 'ask')
  assert.equal(read(code, { cwd: os.tmpdir(), attached: new Map() }), 'ask')
  assert.equal(read(code, { cwd: path.parse(project).root, attached: new Map() }), 'ask')
})
test('超大树/过深树无法证明安全时 ask，文件查询不受其影响', () => {
  const dir = path.join(project, 'large'); fs.mkdirSync(dir)
  for (let i = 0; i < 4001; i++) put(path.join(dir, `file-${i}.ts`), '')
  assert.equal(classify('Glob', { pattern: '*', path: dir }, scope()), 'ask')
  assert.equal(read(path.join(dir, 'file-1.ts')), 'read')
  fs.rmSync(dir, { recursive: true })
  let deep = path.join(project, 'deep')
  for (let i = 0; i < 34; i++) deep = path.join(deep, 'd')
  fs.mkdirSync(deep, { recursive: true })
  assert.equal(classify('Grep', { pattern: '.', path: path.join(project, 'deep') }, scope()), 'ask')
  fs.rmSync(path.join(project, 'deep'), { recursive: true })
})

// Apple/Windows 语义用合成文件系统验证；不会访问网络盘、Windows 注册表或真实 Apple 用户资料。
function simulated(platform, entries, home) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const normalize = (v) => platform === 'win32' ? p.resolve(v).toLowerCase() : p.resolve(v)
  const records = new Map(entries.map(([name, info]) => [normalize(name), { real: name, dir: false, dev: 1, nlink: 1, ...info }]))
  const fail = () => { const e = new Error('synthetic ENOENT'); e.code = 'ENOENT'; throw e }
  const get = (name) => records.get(normalize(name)) || fail()
  const shape = (r) => ({ ...r, isDirectory: () => r.dir, isFile: () => !r.dir && !r.special, isSymbolicLink: () => !!r.link })
  const fakeFs = {
    constants: { R_OK: 4, X_OK: 1 }, accessSync: (name) => { if (get(name).unreadable) throw new Error('synthetic EACCES') },
    realpathSync: { native: (name) => get(name).real },
    statSync: (name) => shape(get(name)), lstatSync: (name) => shape(get(name)),
    readdirSync: (name) => { get(name); const names = []; for (const r of records.values()) if (normalize(p.dirname(r.real)) === normalize(name) && normalize(r.real) !== normalize(name)) names.push(p.basename(r.real)); return [...new Set(names)] }
  }
  const context = {
    exports: {}, process: { platform },
    require: (name) => { if (name === 'node:fs') return fakeFs; if (name === 'node:path') return p; if (name === 'node:os') return { homedir: () => home }; throw new Error('Unexpected import: ' + name) }
  }
  vm.runInNewContext(fs.readFileSync(process.env.QUERY_POLICY_MODULE, 'utf8'), context)
  return context.exports.classifyQueryTool
}
test('Windows 盘符/斜杠/大小写/目录边界，并拒绝 ADS/UNC/设备/盘符相对路径', () => {
  const c = simulated('win32', [['C:\\Project', { dir: true }], ['C:\\Project\\src', { dir: true }], ['C:\\Project\\src\\Main.ts', {}], ['C:\\Project-other\\main.ts', {}], ['C:\\Extra', { dir: true }], ['C:\\Extra\\note.md', {}]], 'C:\\Users\\Synthetic')
  const s = { cwd: 'C:\\PROJECT', attached: new Map() }
  assert.equal(c('Read', { file_path: 'c:/project/src/main.ts' }, s), 'read')
  assert.equal(c('Read', { file_path: 'src/Main.ts' }, s), 'read')
  assert.equal(c('Read', { file_path: 'C:\\Project-other\\main.ts' }, s), 'ask')
  assert.equal(c('Read', { file_path: 'c:/extra/note.md' }, { ...s, attached: new Map([['C:\\EXTRA', true]]) }), 'read')
  for (const file_path of ['C:src\\Main.ts', 'C:\\Project\\src\\Main.ts:secret', '\\\\server\\share\\file', '\\\\?\\C:\\Project\\src\\Main.ts', '\\\\.\\NUL', 'NUL', 'src\\Main.ts.', 'src\\Main.ts ']) assert.equal(c('Read', { file_path }, s), 'ask')
})
test('Apple /tmp realpath 别名不拒绝正常项目，但不扩大边界或擅自折叠大小写', () => {
  const c = simulated('darwin', [
    ['/tmp/project', { dir: true, real: '/private/tmp/project' }], ['/private/tmp/project', { dir: true }],
    ['/tmp/project/main.ts', { real: '/private/tmp/project/main.ts' }], ['/private/tmp/project/main.ts', {}],
    ['/private/tmp/project-other/main.ts', {}], ['/private/tmp', { dir: true }]
  ], '/Users/Synthetic')
  const s = { cwd: '/tmp/project', attached: new Map() }
  assert.equal(c('Read', { file_path: 'main.ts' }, s), 'read')
  assert.equal(c('Read', { file_path: '/private/tmp/project-other/main.ts' }, s), 'ask')
  assert.equal(c('Read', { file_path: 'MAIN.ts' }, s), 'ask')
  assert.equal(c('Read', { file_path: '/private/tmp/project/main.ts' }, { cwd: '/private/tmp', attached: new Map() }), 'ask')
})
test('合成跨设备、特殊文件、权限失败不会自动读取', () => {
  const c = simulated('linux', [['/synthetic/project', { dir: true }], ['/synthetic/project/mount.ts', { dev: 2 }], ['/synthetic/project/fifo', { special: true }], ['/synthetic/project/no.ts', { unreadable: true }]], '/synthetic/home')
  for (const file_path of ['mount.ts', 'fifo', 'no.ts']) assert.equal(c('Read', { file_path }, { cwd: '/synthetic/project', attached: new Map() }), 'ask')
})

test('明确附加的符号链接根仍不自动授权其外部目的地', { skip: process.platform === 'win32' }, () => {
  const fileLink = path.join(sandbox, 'attachment-alias.md')
  const dirLink = path.join(sandbox, 'attachment-alias-dir')
  fs.symlinkSync(attachment, fileLink); fs.symlinkSync(attached, dirLink)
  try {
    assert.equal(read(fileLink, { ...scope(), attached: new Map([[fileLink, false]]) }), 'ask')
    assert.equal(read(path.join(dirLink, 'note.md'), { ...scope(), attached: new Map([[dirLink, true]]) }), 'ask')
  } finally { fs.unlinkSync(fileLink); fs.unlinkSync(dirLink) }
})
test('Windows 真实路径重定向到 UNC/设备命名空间时不授予项目范围', () => {
  const c = simulated('win32', [['Z:\\Project', { dir: true, real: '\\\\server\\share\\Project' }], ['Z:\\Project\\main.ts', { real: '\\\\server\\share\\Project\\main.ts' }]], 'C:\\Users\\Synthetic')
  assert.equal(c('Read', { file_path: 'main.ts' }, { cwd: 'Z:\\Project', attached: new Map() }), 'ask')
})
