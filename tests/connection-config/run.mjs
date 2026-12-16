#!/usr/bin/env node
// node tests/connection-config/run.mjs；只读入源码，所有配置均为临时合成数据。
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import installedTypeScript from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
// TS 7 的主导出不再带 transpileModule。只查找已安装的本地兼容版本；
// 可用 TYPESCRIPT_MODULE_PATH 指定模块，不调用 npm、CLI 或任何网络。
const require = createRequire(import.meta.url)
let ts = installedTypeScript
if (typeof ts.transpileModule !== 'function') {
  const candidates = [process.env.TYPESCRIPT_MODULE_PATH]
  for (const bin of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.resolve(bin, '../lib/node_modules/typescript'))
    for (const executable of ['tsc', 'tsserver']) {
      try { candidates.push(path.resolve(path.dirname(fs.realpathSync(path.join(bin, executable))), '..')) } catch { /* 不存在 */ }
    }
  }
  for (const candidate of [...new Set(candidates.filter(Boolean))]) {
    try {
      const compiler = require(candidate)
      if (typeof compiler.transpileModule === 'function') { ts = compiler; break }
    } catch { /* 未安装，不尝试下载 */ }
  }
}
assert.equal(typeof ts.transpileModule, 'function', '需要本地 TypeScript transpileModule；可设置 TYPESCRIPT_MODULE_PATH 指向兼容版本')
const sourceFile = path.join(root, 'src/main/connection-config.ts')
const compiled = ts.transpileModule(fs.readFileSync(sourceFile, 'utf8'), {
  fileName: sourceFile,
  reportDiagnostics: true,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, strict: true }
})
assert.equal((compiled.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error).length, 0)
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-connection-config-'))
let passed = 0
let blockedOutsideReads = 0
let forbiddenCalls = 0

function fixture(platform = 'linux') {
  const dir = fs.mkdtempSync(path.join(temporary, 'case-'))
  const home = path.join(dir, 'home')
  const project = path.join(dir, 'workspace', 'project')
  const cwd = path.join(project, 'sub')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(cwd, { recursive: true })
  const reads = []
  const unreadable = new Set()
  const missing = () => Object.assign(new Error('isolated missing file'), { code: 'ENOENT' })
  const blocked = (name) => () => {
    forbiddenCalls++
    throw new Error(`Forbidden side effect: ${name}`)
  }
  const inside = (file) => {
    const relative = path.relative(dir, path.resolve(String(file)))
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  }
  const localFs = new Proxy({
    readFileSync(file, ...args) {
      // 根到 cwd 的祖先查找会遇到临时目录外路径；只合成 ENOENT，不触达真实 FS。
      if (!inside(file)) { blockedOutsideReads++; throw missing() }
      reads.push(path.resolve(String(file)))
      if (unreadable.has(String(file))) throw Object.assign(new Error('READ_ERROR_WITH_SECRET'), { code: 'EACCES' })
      // 同时阻止符号链接穿出隔离目录。
      if (fs.existsSync(file) && !inside(fs.realpathSync(file))) throw new Error('Escaped fixture')
      return fs.readFileSync(file, ...args)
    }
  }, { get(target, name) { return name in target ? target[name] : blocked(`fs.${String(name)}`) } })
  const forbiddenModule = (name) => new Proxy(blocked(name), {
    get(_target, prop) { return forbiddenModule(`${name}.${String(prop)}`) },
    apply() { return blocked(name)() }
  })
  const imports = { 'node:fs': localFs, 'node:os': { homedir: () => home }, 'node:path': path, 'node:crypto': crypto }
  const module = { exports: {} }
  const sandbox = {
    module, exports: module.exports, URL, Buffer,
    process: Object.freeze({ platform }),
    require(name) {
      if (Object.hasOwn(imports, name)) return imports[name]
      // 所有其他导入（包括 child_process、http、net、SDK）均不可用。
      return forbiddenModule(`require(${name})`)
    },
    fetch: blocked('fetch'), WebSocket: blocked('WebSocket'), XMLHttpRequest: blocked('XMLHttpRequest'),
    setTimeout: blocked('setTimeout'), setInterval: blocked('setInterval'),
    console: { log: blocked('console.log'), warn: blocked('console.warn'), error: blocked('console.error') }
  }
  vm.runInNewContext(compiled.outputText, sandbox, { filename: 'connection-config.cjs', timeout: 1000 })
  const resolve = module.exports.resolveConnectionConfig
  assert.equal(typeof resolve, 'function')
  const write = (file, content) => {
    assert.ok(inside(file))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
    return file
  }
  const user = (content, local = false) => write(path.join(home, '.claude', local ? 'settings.local.json' : 'settings.json'), content)
  const projectSettings = (directory, content, local = false) => write(path.join(directory, '.claude', local ? 'settings.local.json' : 'settings.json'), content)
  const credentials = (content, directory = path.join(home, '.claude')) => write(path.join(directory, '.credentials.json'), content)
  const run = (env = {}, directory = cwd, overrides) => resolve(env, directory, overrides)
  return { dir, home, project, cwd, reads, unreadable, write, user, projectSettings, credentials, run, resolve }
}

function test(name, action) {
  action()
  passed++
  console.log(`ok ${passed} - ${name}`)
}
const display = (config) => JSON.stringify({ ...config, env: undefined })
const noLeak = (config, secrets) => {
  for (const secret of secrets) assert.ok(!display(config).includes(secret), `Leaked synthetic secret: ${secret}`)
}

try {
  test('空配置为未配置，未知网关绝不回退官方，SHA-256 稳定且无异步副作用', () => {
    const f = fixture()
    const a = f.run()
    assert.equal(a.credential, 'missing')
    assert.equal(a.authMethod, 'none')
    assert.equal(a.gateway, '')
    assert.match(a.gatewaySource, /未.*确认.*不回退/)
    assert.equal(a.settingsModel, '')
    assert.equal(a.oauthConfigured, false)
    assert.equal(a.oauthUnknown, false)
    assert.equal(a.apiKeyHelper, false)
    assert.equal(a.cloud, false)
    assert.equal(a.issues.length, 0)
    assert.match(a.fingerprint, /^[a-f0-9]{64}$/)
    assert.equal(a.fingerprint, f.run().fingerprint)
    assert.ok(!('then' in a))
    assert.equal(a.files[0], path.join(f.home, '.claude', 'settings.json'))
  })

  test('缺省 cwd 使用 mock homedir 而不使用 sandbox 当前目录', () => {
    const f = fixture()
    f.projectSettings(f.home, { env: { ANTHROPIC_API_KEY: 'HOME_TEST_KEY' } })
    assert.equal(f.resolve({}).env.ANTHROPIC_API_KEY, 'HOME_TEST_KEY')
  })

  test('CC Switch 更换用户 settings 的网关和 Key 均立即识别', () => {
    const f = fixture()
    f.user({ env: { ANTHROPIC_BASE_URL: 'https://first.example/v1', ANTHROPIC_API_KEY: 'SWITCH_KEY_ONE' } })
    const a = f.run()
    f.user({ env: { ANTHROPIC_BASE_URL: 'https://second.example/route', ANTHROPIC_API_KEY: 'SWITCH_KEY_ONE' } })
    const b = f.run()
    f.user({ env: { ANTHROPIC_BASE_URL: 'https://second.example/route', ANTHROPIC_API_KEY: 'SWITCH_KEY_TWO' } })
    const c = f.run()
    assert.equal(a.gateway, 'https://first.example')
    assert.equal(b.gateway, 'https://second.example')
    assert.equal(c.env.ANTHROPIC_API_KEY, 'SWITCH_KEY_TWO')
    assert.equal(c.credential, 'configured')
    assert.equal(c.authMethod, 'api_key')
    assert.notEqual(a.fingerprint, b.fingerprint)
    assert.notEqual(b.fingerprint, c.fingerprint)
    noLeak(c, ['SWITCH_KEY_ONE', 'SWITCH_KEY_TWO'])
  })

  test('CLAUDE_CONFIG_DIR 选择自定义 settings 和凭据，不读取默认用户配置', () => {
    const f = fixture()
    f.user({ env: { ANTHROPIC_API_KEY: 'MUST_NOT_USE' } })
    const custom = path.join(f.dir, 'custom-config')
    f.write(path.join(custom, 'settings.json'), { model: 'custom-model', env: { ANTHROPIC_BASE_URL: 'http://localhost:8080/api' } })
    f.credentials({ claudeAiOauth: { refreshToken: 'CUSTOM_REFRESH_SECRET' } }, custom)
    const a = f.run({ CLAUDE_CONFIG_DIR: custom })
    assert.equal(a.env.ANTHROPIC_API_KEY, undefined)
    assert.equal(a.settingsModel, 'custom-model')
    assert.equal(a.oauthConfigured, true)
    assert.equal(a.gateway, 'http://localhost:8080')
    assert.ok(!f.reads.includes(path.join(f.home, '.claude', 'settings.json')))
    assert.ok(!f.reads.includes(path.join(f.home, '.claude', '.credentials.json')))
    assert.equal(a.files[0], path.join(custom, 'settings.json'))
    noLeak(a, ['MUST_NOT_USE', 'CUSTOM_REFRESH_SECRET'])
  })

  test('相对 CLAUDE_CONFIG_DIR 按显式 cwd 解析', () => {
    const f = fixture()
    f.write(path.join(f.cwd, 'config', 'settings.json'), { model: 'relative' })
    assert.equal(f.run({ CLAUDE_CONFIG_DIR: './config' }).settingsModel, 'relative')
  })

  test('用户与项目从祖先根到 cwd 合并，local 后覆盖，保留数字 env', () => {
    const f = fixture()
    f.user({ model: 'user', env: { LEVEL: 'user', ANTHROPIC_API_KEY: 'USER_KEY' } })
    f.user({ model: 'user-local', env: { LEVEL: 'user-local' } }, true)
    f.projectSettings(f.dir, { model: 'ancestor', env: { LEVEL: 'ancestor', ANCESTOR: 'yes' } })
    f.projectSettings(f.project, { model: 'project', env: { LEVEL: 'project', ANTHROPIC_BASE_URL: 'https://project.example' } })
    f.projectSettings(f.project, { model: 'project-local', env: { LEVEL: 'project-local' } }, true)
    f.projectSettings(f.cwd, { model: 'cwd', env: { LEVEL: 'cwd' } })
    f.projectSettings(f.cwd, { model: ' cwd-local ', env: { LEVEL: 'cwd-local', PORT: 42 } }, true)
    const base = Object.freeze({ LEVEL: 'base', KEEP: 'untouched', ANTHROPIC_BASE_URL: 'https://base.example' })
    const a = f.run(base)
    assert.equal(a.env.LEVEL, 'cwd-local')
    assert.equal(a.env.ANCESTOR, 'yes')
    assert.equal(a.env.PORT, '42')
    assert.equal(a.env.KEEP, 'untouched')
    assert.equal(base.LEVEL, 'base')
    assert.equal(a.settingsModel, 'cwd-local')
    assert.equal(a.gateway, 'https://project.example')
    assert.match(a.gatewaySource, /Claude 项目设置/)
    assert.equal(new Set(a.files).size, a.files.length)
    assert.ok(a.files.indexOf(path.join(f.dir, '.claude', 'settings.json')) < a.files.indexOf(path.join(f.cwd, '.claude', 'settings.json')))
  })

  test('不存在的 cwd 仍读取已有祖先，不读取兄弟目录', () => {
    const f = fixture()
    f.projectSettings(f.project, { model: 'parent' })
    f.projectSettings(path.join(f.project, 'sibling'), { model: 'sibling' })
    assert.equal(f.run({}, path.join(f.project, 'nonexistent', 'deep')).settingsModel, 'parent')
  })

  test('自定义 overrides 最后覆盖项目，来源中文且指纹跟随最终值', () => {
    const f = fixture()
    f.projectSettings(f.cwd, { env: { ANTHROPIC_BASE_URL: 'https://project.example', ANTHROPIC_API_KEY: 'PROJECT_KEY' } })
    const overrides = Object.freeze({ ANTHROPIC_BASE_URL: 'https://custom.example/path?key=CUSTOM_QUERY', ANTHROPIC_API_KEY: 'CUSTOM_KEY' })
    const a = f.run({}, f.cwd, overrides)
    assert.equal(a.gateway, 'https://custom.example')
    assert.equal(a.gatewaySource, 'DeskCode 自定义')
    assert.equal(a.env.ANTHROPIC_API_KEY, 'CUSTOM_KEY')
    assert.equal(a.env.ANTHROPIC_BASE_URL, overrides.ANTHROPIC_BASE_URL)
    assert.notEqual(a.fingerprint, f.run({}, f.cwd, { ...overrides, ANTHROPIC_API_KEY: 'CUSTOM_KEY_CHANGED' }).fingerprint)
    assert.equal(f.run().gateway, 'https://project.example')
    noLeak(a, ['PROJECT_KEY', 'CUSTOM_KEY', 'CUSTOM_QUERY'])
  })

  test('显式双 Key 不被最终覆盖层掩盖', () => {
    const f = fixture()
    f.user({ env: { ANTHROPIC_AUTH_TOKEN: 'TOKEN_CONFLICT' } })
    const a = f.run({}, f.cwd, { ANTHROPIC_API_KEY: 'KEY_CONFLICT' })
    assert.equal(a.credential, 'conflict')
    assert.equal(a.authMethod, 'conflict')
    assert.ok(a.issues.some((x) => x.includes('多种显式认证')))
    noLeak(a, ['TOKEN_CONFLICT', 'KEY_CONFLICT'])
  })

  test('相同字符串的 API Key 与 Auth Token 仍视为双凭据', () => {
    const a = fixture().run({ ANTHROPIC_API_KEY: 'SAME_SECRET', ANTHROPIC_AUTH_TOKEN: 'SAME_SECRET' })
    assert.equal(a.credential, 'conflict')
    noLeak(a, ['SAME_SECRET'])
  })

  test('仅 Auth Token、空白凭据及 OAuth env 的静态识别', () => {
    const f = fixture()
    assert.equal(f.run({ ANTHROPIC_AUTH_TOKEN: 'AUTH_SECRET' }).authMethod, 'auth_token')
    assert.equal(f.run({ ANTHROPIC_API_KEY: '  ', ANTHROPIC_AUTH_TOKEN: '' }).credential, 'missing')
    const a = f.run({ CLAUDE_CODE_OAUTH_TOKEN: 'ENV_OAUTH_SECRET' })
    assert.equal(a.oauthConfigured, true)
    assert.equal(a.authMethod, 'oauth_token')
    assert.equal(f.run({ CLAUDE_CODE_OAUTH_TOKEN: 'ENV_OAUTH_SECRET', ANTHROPIC_API_KEY: 'API_SECRET' }).credential, 'conflict')
    noLeak(a, ['ENV_OAUTH_SECRET'])
  })

  test('代理、模型、云、证书与配置目录的相关环境变化均使指纹失效', () => {
    const f = fixture()
    const initial = f.run().fingerprint
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'ANTHROPIC_MODEL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_PROFILE', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS', 'AZURE_TENANT_ID', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'CLAUDE_CONFIG_DIR']) {
      assert.notEqual(f.run({ [key]: 'SYNTHETIC_A' }).fingerprint, initial, key)
      assert.notEqual(f.run({ [key]: 'SYNTHETIC_A' }).fingerprint, f.run({ [key]: 'SYNTHETIC_B' }).fingerprint, key)
    }
    assert.notEqual(f.run({ CLAUDE_CODE_USE_BEDROCK: '1' }).fingerprint, initial)
  })

  test('内容和长度改变但 mtime 不变时仍更新 settings 指纹', () => {
    const f = fixture()
    const file = f.user({ env: { ANTHROPIC_API_KEY: 'KEY_ONE' } })
    const fixed = new Date('2024-01-01T00:00:00.000Z')
    fs.utimesSync(file, fixed, fixed)
    const a = f.run()
    f.user({ env: { ANTHROPIC_API_KEY: 'KEY_TWO' } })
    fs.utimesSync(file, fixed, fixed)
    assert.equal(fs.statSync(file).mtimeMs, fixed.getTime())
    const b = f.run()
    assert.notEqual(a.fingerprint, b.fingerprint)
    assert.equal(b.env.ANTHROPIC_API_KEY, 'KEY_TWO')
  })

  test('非 env 字段、原始空白和无效 UTF-8 字节都纳入完整内容指纹', () => {
    const f = fixture()
    const file = f.user('{"model":"same","other":"one"}')
    const a = f.run().fingerprint
    f.user('{"model":"same","other":"two"}')
    const b = f.run().fingerprint
    assert.notEqual(a, b)
    f.user(' {"model":"same","other":"two"} ')
    assert.notEqual(b, f.run().fingerprint)
    fs.writeFileSync(file, Buffer.from([0xff]))
    const c = f.run().fingerprint
    fs.writeFileSync(file, Buffer.from([0xfe]))
    assert.notEqual(c, f.run().fingerprint)
  })

  test('凭据文件增删与相同 mtime 更新均影响指纹且不导出原文', () => {
    const f = fixture()
    const initial = f.run()
    const file = f.credentials({ claudeAiOauth: { accessToken: 'OAUTH_SECRET_A', refreshToken: 'REFRESH_A', expiresAt: 0 } })
    const fixed = new Date('2024-01-01T00:00:00.000Z')
    fs.utimesSync(file, fixed, fixed)
    const a = f.run()
    assert.equal(a.oauthConfigured, true)
    assert.equal(a.authMethod, 'oauth')
    assert.equal(a.credential, 'configured')
    assert.notEqual(initial.fingerprint, a.fingerprint)
    f.credentials({ claudeAiOauth: { accessToken: 'OAUTH_SECRET_B', refreshToken: 'REFRESH_B', expiresAt: 0 } })
    fs.utimesSync(file, fixed, fixed)
    const b = f.run()
    assert.notEqual(a.fingerprint, b.fingerprint)
    noLeak(a, ['OAUTH_SECRET_A', 'REFRESH_A'])
    noLeak(b, ['OAUTH_SECRET_B', 'REFRESH_B'])
    assert.equal(b.env.claudeAiOauth, undefined)
    assert.equal(b.env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
    fs.unlinkSync(file)
    assert.equal(f.run().fingerprint, initial.fingerprint)
  })

  test('OAuth 空对象、畸形对象与其他服务 token 不冒充已配置', () => {
    const f = fixture()
    for (const value of [{}, { accessToken: 123 }, [], null, { accessToken: ' ' }]) {
      f.credentials({ claudeAiOauth: value })
      const a = f.run()
      assert.equal(a.oauthConfigured, false)
      assert.equal(a.credential, 'missing')
      assert.ok(a.issues.length > 0)
    }
    f.credentials({ unrelatedService: { accessToken: 'UNRELATED_SECRET' } })
    assert.equal(f.run().oauthConfigured, false)
  })

  test('缓存 OAuth 与显式 Key 共存不制造虚假冲突', () => {
    const f = fixture()
    f.credentials({ claudeAiOauth: { accessToken: 'CACHED_OAUTH_SECRET' } })
    const a = f.run({ ANTHROPIC_API_KEY: 'EXPLICIT_KEY' })
    assert.equal(a.oauthConfigured, true)
    assert.equal(a.credential, 'configured')
    assert.equal(a.authMethod, 'api_key')
  })

  test('macOS 无凭据文件只报告未知，绝不执行 security/CLI', () => {
    const f = fixture('darwin')
    const a = f.run()
    assert.equal(a.oauthConfigured, false)
    assert.equal(a.oauthUnknown, true)
    assert.equal(a.credential, 'missing')
    assert.ok(a.notices.some((x) => x.includes('钥匙串')))
    f.credentials({ claudeAiOauth: { refreshToken: 'MAC_REFRESH_SECRET' } })
    assert.equal(f.run().oauthConfigured, true)
    assert.equal(f.run().oauthUnknown, false)
  })

  test('Mac 已有 API 凭据不提示无关钥匙串未知，helper 和云开关说明不阻断', () => {
    const mac = fixture('darwin').run({ ANTHROPIC_API_KEY: 'MAC_FAKE_KEY', ANTHROPIC_BASE_URL: 'https://mac.example' })
    assert.equal(mac.credential, 'configured')
    assert.equal(mac.oauthUnknown, false)
    assert.equal(mac.issues.length, 0)
    assert.ok(!mac.notices.some(x => /钥匙串|OAuth/.test(x)))
    const helper = fixture()
    helper.user({ apiKeyHelper: 'FAKE_HELPER' })
    assert.equal(helper.run().issues.length, 0)
    assert.equal(fixture().run({ CLAUDE_CODE_USE_BEDROCK: '1' }).issues.length, 0)
  })

  test('apiKeyHelper 仅检查配置、不执行且支持项目空串清除', () => {
    const f = fixture()
    f.user({ apiKeyHelper: 'curl https://not-allowed.example/HELPER_SECRET' })
    const a = f.run()
    assert.equal(a.apiKeyHelper, true)
    assert.equal(a.authMethod, 'helper')
    assert.equal(a.credential, 'configured')
    assert.ok(a.notices.some((x) => x.includes('未执行')))
    noLeak(a, ['HELPER_SECRET', 'not-allowed.example'])
    f.projectSettings(f.cwd, { apiKeyHelper: '' })
    assert.equal(f.run().apiKeyHelper, false)
  })

  test('云开关不冒充网关或 OAuth，只报告声明的认证模式', () => {
    const f = fixture()
    for (const key of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
      const a = f.run({ [key]: '1', ANTHROPIC_BASE_URL: 'https://unused.example/key' })
      assert.equal(a.cloud, true)
      assert.equal(a.gateway, '')
      assert.equal(a.oauthConfigured, false)
      assert.equal(a.authMethod, 'third_party')
      assert.equal(a.credential, 'configured')
      assert.match(a.gatewaySource, /未确认/)
      assert.ok(a.notices.some((x) => x.includes('未验证')))
    }
    for (const value of ['0', 'false', 'FALSE', '']) assert.equal(f.run({ CLAUDE_CODE_USE_BEDROCK: value }).cloud, false)
    assert.equal(f.run({ CLAUDE_CODE_USE_BEDROCK: 'true' }).cloud, true)
    assert.ok(f.run({ CLAUDE_CODE_USE_BEDROCK: 'CLOUD_FLAG_SECRET' }).issues.some((x) => x.includes('布尔')))
    assert.equal(f.run({ CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_BEDROCK: '1' }).credential, 'conflict')
  })

  test('网关显示只含 origin，原始 env 保留 user/pass/path/query/hash 供运行', () => {
    const f = fixture()
    const url = 'https://USER_SECRET:PASS_SECRET@gateway.example:8443/PATH_SECRET?key=QUERY_SECRET#HASH_SECRET'
    const a = f.run({ ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'API_SECRET' })
    assert.equal(a.gateway, 'https://gateway.example:8443')
    assert.equal(a.env.ANTHROPIC_BASE_URL, url)
    noLeak(a, ['USER_SECRET', 'PASS_SECRET', 'PATH_SECRET', 'QUERY_SECRET', 'HASH_SECRET', 'API_SECRET'])
    assert.equal(f.run({ ANTHROPIC_BASE_URL: 'http://[::1]:8080/key' }).gateway, 'http://[::1]:8080')
  })

  test('非法 URL 产生无泄漏诊断，不静默回退官方', () => {
    const f = fixture()
    for (const url of ['not-a-url/URL_SECRET', '/relative/URL_SECRET', 'ftp://a.example/URL_SECRET', 'javascript:URL_SECRET', 'http://', 'https://', 'https://a.example:99999/URL_SECRET', 'https://a.example/\nURL_SECRET', 'https:\\a.example\\URL_SECRET', '   ']) {
      const a = f.run({ ANTHROPIC_BASE_URL: url })
      assert.equal(a.gateway, '', url)
      assert.equal(a.env.ANTHROPIC_BASE_URL, url)
      assert.ok(a.issues.some((x) => x.includes('有效的 HTTP/HTTPS')), url)
      noLeak(a, ['URL_SECRET'])
    }
  })

  test('损坏 JSON 安全诊断，继续读取项目有效配置', () => {
    const f = fixture()
    f.user('{"env":{"ANTHROPIC_API_KEY":"BROKEN_JSON_SECRET"}, !!!}')
    f.projectSettings(f.cwd, { model: 'valid-after-invalid', env: { ANTHROPIC_API_KEY: 'VALID_KEY' } })
    f.credentials('{ BROKEN_CREDENTIAL_SECRET')
    const a = f.run()
    assert.equal(a.settingsModel, 'valid-after-invalid')
    assert.equal(a.env.ANTHROPIC_API_KEY, 'VALID_KEY')
    assert.equal(a.issues.filter((x) => x.includes('不是有效 JSON')).length, 2)
    noLeak(a, ['BROKEN_JSON_SECRET', 'BROKEN_CREDENTIAL_SECRET', 'VALID_KEY'])
  })

  test('无效根、env、model、helper 与字段值均诊断但不污染有效配置', () => {
    const f = fixture()
    for (const root of ['[]', 'null', '"ROOT_SECRET"', '1']) {
      f.user(root)
      assert.ok(f.run().issues.some((x) => x.includes('必须是 JSON 对象')))
    }
    f.user({ model: 'keep-model', env: { ANTHROPIC_API_KEY: 'KEEP_KEY' }, apiKeyHelper: 'helper' })
    f.projectSettings(f.cwd, { env: { BAD_SECRET_NAME: { secret: 'BAD_SECRET_VALUE' }, BOOLEAN: true, NIL: null, VALID_NUMBER: 3 }, model: 9, apiKeyHelper: [] })
    const a = f.run()
    assert.equal(a.settingsModel, 'keep-model')
    assert.equal(a.apiKeyHelper, true)
    assert.equal(a.env.VALID_NUMBER, '3')
    assert.equal(a.env.BAD_SECRET_NAME, undefined)
    assert.equal(a.env.BOOLEAN, undefined)
    assert.equal(a.env.NIL, undefined)
    assert.ok(a.issues.length >= 3)
    noLeak(a, ['KEEP_KEY', 'BAD_SECRET_NAME', 'BAD_SECRET_VALUE'])
    f.projectSettings(f.cwd, { env: [], model: '' })
    assert.ok(f.run().issues.some((x) => x.includes('env 必须是对象')))
  })

  test('读取权限失败不泄露异常原文，且不忽略故障', () => {
    const f = fixture()
    const file = f.user({})
    f.unreadable.add(file)
    const a = f.run()
    assert.ok(a.issues.some((x) => x.includes('无法读取')))
    noLeak(a, ['READ_ERROR_WITH_SECRET'])
  })

  test('__proto__ 环境键作为字符串处理，不污染原型', () => {
    const f = fixture()
    f.user('{"env":{"__proto__":"ordinary-env-value","constructor":"another-value"}}')
    const a = f.run()
    assert.equal(a.env.__proto__, 'ordinary-env-value')
    assert.equal(a.env.constructor, 'another-value')
    assert.equal({}.polluted, undefined)
  })

  test('最终环境切换配置目录时只读取最终目录凭据并识别其变化', () => {
    const f = fixture()
    const custom = path.join(f.dir, 'final-credentials')
    f.user({ env: { CLAUDE_CONFIG_DIR: custom } })
    f.credentials({ claudeAiOauth: { accessToken: 'INITIAL_DIR_SECRET' } })
    const initial = f.run()
    assert.equal(initial.oauthConfigured, false)
    f.credentials({ claudeAiOauth: { accessToken: 'FINAL_DIR_SECRET' } }, custom)
    const a = f.run()
    assert.equal(a.oauthConfigured, true)
    assert.notEqual(initial.fingerprint, a.fingerprint)
    assert.ok(!f.reads.includes(path.join(f.home, '.claude', '.credentials.json')))
    noLeak(a, ['INITIAL_DIR_SECRET', 'FINAL_DIR_SECRET'])
  })

  assert.equal(forbiddenCalls, 0, 'No network, CLI, helper, timers, logs or writes in resolver')
  assert.ok(blockedOutsideReads > 0, 'Real ancestor paths were isolated rather than read')
  console.log(`\nPASS ${passed} tests; TypeScript ${ts.version}; forbidden side effects: ${forbiddenCalls}; real filesystem ancestor reads blocked: ${blockedOutsideReads}`)
} finally {
  fs.rmSync(temporary, { recursive: true, force: true })
}
