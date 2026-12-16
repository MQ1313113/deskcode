// Run: node --test tests/env-local/run.cjs
// Product TS/TSX is bundled locally. No Electron launch, CLI/model invocation,
// HTTP server, external network, package installation or real user directory.
const assert = require('node:assert/strict')
const { before, test } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { rolldown } = require('rolldown')
const repo = path.resolve(__dirname, '../..')
let envCode, storeCode, rendererCode, defaults
const plain = (value) => JSON.parse(JSON.stringify(value))
const blocked = (name) => () => { throw new Error(`FORBIDDEN side effect: ${name}`) }

async function bundle(file, external) {
  const build = await rolldown({
    input: path.join(repo, file), platform: 'node', external,
    resolve: { alias: { '@shared': path.join(repo, 'src/shared') } },
    transform: { jsx: { runtime: 'automatic' } }
  })
  try { return (await build.generate({ format: 'cjs' })).output.find((item) => item.type === 'chunk').code }
  finally { await build.close() }
}
function execute(code, localRequire, globals = {}) {
  const module = { exports: {} }
  const context = vm.createContext({ module, exports: module.exports, require: localRequire,
    console, Buffer, process: { platform: 'linux', arch: 'x64', env: {}, execPath: '/fake/node' },
    setTimeout: blocked('timer'), clearTimeout: () => {}, fetch: blocked('fetch'), ...globals })
  vm.runInContext(code, context, { filename: 'isolated-product.cjs' })
  return module.exports
}
before(async () => {
  [envCode, storeCode, rendererCode] = await Promise.all([
    bundle('src/main/env.ts', () => true),
    bundle('src/main/store.ts', ['electron']),
    bundle('src/renderer/src/components/Dialogs.tsx', () => true)
  ])
  const types = execute(await bundle('src/shared/types.ts', () => true), (id) => { throw Error(`Unexpected shared runtime import ${id}`) })
  defaults = plain(types.DEFAULT_SETTINGS)
})

function connection(extra = {}) {
  return {
    env: { ANTHROPIC_BASE_URL: 'https://gateway.example/private/DO_NOT_SHOW', ANTHROPIC_API_KEY: 'SECRET_NOT_FOR_UI' },
    settingsModel: 'fixture', files: ['/fake/config/settings.json'], fingerprint: 'opaque-fixture',
    gateway: 'https://gateway.example', gatewaySource: '配置文件 #1 的 ANTHROPIC_BASE_URL',
    credential: 'configured', authMethod: 'api_key', issues: [], apiKeyHelper: false,
    cloud: false, oauthConfigured: false, oauthUnknown: false, ...extra
  }
}
function environment(config = connection(), opts = {}) {
  const calls = []
  const settings = { ...defaults, ...opts.settings }
  const claude = {
    invalidateShellEnv: () => calls.push(['invalidateShellEnv']),
    invalidateClaudeCache: () => calls.push(['invalidateClaudeCache']),
    resolveClaudeConnection: async (cwd) => { calls.push(['resolveClaudeConnection', cwd]); return config },
    findClaude: async (force) => { calls.push(['findClaude', force]); return opts.noClaude ? null : { path: '/fake/claude', version: '99.0.0', source: 'system' } },
    findGitBash: () => '/fake/bash', loadShellEnv: async () => ({ PATH: '/fake/bin' }),
    run: async (cmd, args) => {
      calls.push(['run', cmd, ...args])
      if (cmd === 'git' && args.join(' ') === '--version') return { code: 0, stdout: 'git version 2.50.0', stderr: '' }
      if (cmd === 'xcode-select' && args.join(' ') === '-p') return { code: 0, stdout: '/fake/developer', stderr: '' }
      throw Error(`Forbidden CLI invocation ${cmd} ${args.join(' ')}`)
    },
    buildSpawnEnv: blocked('unexpected buildSpawnEnv'), getAuthStatus: blocked('auth status')
  }
  const electron = { shell: { openExternal: blocked('openExternal') } }
  Object.defineProperty(electron, 'net', { get: blocked('electron.net import') })
  const api = execute(envCode, (id) => {
    if (id === 'electron') return electron
    if (id === 'node:child_process') return { spawn: blocked('spawn') }
    if (id === 'node:fs') return { existsSync: () => false }
    if (id === './claude') return claude
    if (id === './store') return { getSettings: () => settings }
    if (id === './oplog') return { oplog: blocked('oplog') }
    throw Error(`Unexpected import ${id}`)
  }, { process: { platform: opts.platform || 'linux', arch: opts.platform === 'darwin' ? 'arm64' : 'x64', env: {} } })
  return { api, calls }
}
const item = (report, id) => report.items.find((value) => value.id === id)

test('环境检查先清空 shell 缓存，传入 cwd，保留 IPC 形状；从不调用认证 CLI 或网络', async () => {
  const h = environment()
  const report = await h.api.checkEnv('/fake/project')
  assert.equal(h.calls[0][0], 'invalidateShellEnv')
  assert.equal(h.calls[1][0], 'invalidateClaudeCache')
  assert.deepEqual(h.calls[2], ['resolveClaudeConnection', '/fake/project'])
  assert.equal(report.claudePath, '/fake/claude')
  assert.equal(report.claudeVersion, '99.0.0')
  assert.equal(report.ready, true)
  assert.equal(typeof report.ts, 'number')
  assert.deepEqual(plain(report.items.map((value) => value.id)), ['system', 'claude', 'auth', 'git', 'network'])
  await h.api.checkEnv() // Old callers remain valid.
  assert.equal(h.calls.filter((value) => value[0] === 'resolveClaudeConnection').at(-1)[1], undefined)
})

test('网关只展示脱敏 origin 和中文来源，不把 HTTP 可用性或凭据画成已验证绿灯', async () => {
  const report = await environment().api.checkEnv()
  const gateway = item(report, 'network'), auth = item(report, 'auth')
  assert.equal(gateway.status, 'neutral')
  assert.match(gateway.detail, /https:\/\/gateway\.example/)
  assert.match(gateway.detail, /来源：配置文件 #1/)
  assert.match(gateway.detail, /未发起网络请求；服务可用性尚未验证/)
  assert.equal(auth.status, 'neutral')
  assert.match(auth.detail, /已配置 API Key/)
  assert.match(auth.detail, /未验证凭据有效性/)
  assert.equal(auth.fixable, false)
  const serialized = JSON.stringify(report)
  assert.doesNotMatch(serialized, /SECRET_NOT_FOR_UI|DO_NOT_SHOW|private\/|验证通过|可访问|HTTP 200/)
})

test('已配置 Auth Token 的 Mac 两项均中性，OAuth和钥匙串提示不会泄露到无关项目', async () => {
  const report = await environment(connection({ credential: 'configured', authMethod: 'auth_token', notices: ['未从本地文件确认 OAuth；macOS 钥匙串未读取，状态未知。'] }), { platform: 'darwin' }).api.checkEnv()
  for (const id of ['auth', 'network']) {
    assert.equal(item(report, id).status, 'neutral')
    assert.doesNotMatch(item(report, id).detail, /OAuth|钥匙串|配置提醒/)
  }
  assert.match(item(report, 'auth').detail, /已配置 Auth Token/)
  assert.equal(report.ready, true)
})

test('未知网关保持未知，无官方回退；坏配置只警告、不抛异常', async () => {
  for (const extra of [
    { gateway: '', gatewaySource: '未知来源' },
    { gateway: '', gatewaySource: '基础环境变量（无效 URL）', issues: ['ANTHROPIC_BASE_URL 不是有效的 HTTP/HTTPS URL，未回退默认网关。'] }
  ]) {
    const report = await environment(connection(extra)).api.checkEnv('/fake/project')
    assert.equal(item(report, 'network').status, 'warn')
    assert.match(item(report, 'network').detail, /未解析到有效网关/)
    assert.doesNotMatch(item(report, 'network').detail, /api\.anthropic\.com/)
    if (extra.issues) { assert.equal(item(report, 'auth').status, 'warn'); assert.match(item(report, 'auth').detail, /配置提醒/) }
  }
})

test('自定义模式无有效显式网关时不显示 resolver 的官方默认地址', async () => {
  const h = environment(connection({ env: {}, gateway: 'https://api.anthropic.com', gatewaySource: '默认 Anthropic API（未联网验证）' }), { settings: { connectionMode: 'custom' } })
  const report = await h.api.checkEnv()
  assert.match(item(report, 'network').detail, /未配置有效网关/)
  assert.doesNotMatch(item(report, 'network').detail, /api\.anthropic\.com/)
  assert.equal(item(report, 'network').status, 'warn')
})

test('双凭据冲突和坏 JSON 显示 warn，且绝不声称认证已验证', async () => {
  const report = await environment(connection({ credential: 'conflict', authMethod: 'conflict', issues: ['配置文件 #2 不是有效 JSON。', '同时配置了多种显式认证凭据。'] })).api.checkEnv()
  const auth = item(report, 'auth')
  assert.equal(auth.status, 'warn')
  assert.match(auth.detail, /相互冲突/)
  assert.match(auth.detail, /不是有效 JSON/)
  assert.equal(auth.fixable, false)
  assert.equal(report.ready, true)
})

test('OAuth、helper 和云厂商仅提示本地已配置，helper 不执行', async () => {
  const fixtures = [
    { authMethod: 'oauth', oauthConfigured: true, expected: /本地 OAuth 登录配置/ },
    { authMethod: 'helper', apiKeyHelper: true, expected: /apiKeyHelper（未执行）/ },
    { authMethod: 'third_party', cloud: true, gateway: '', gatewaySource: '云厂商模式，实际网关未确认', expected: /云厂商认证/ }
  ]
  for (const fixture of fixtures) {
    const report = await environment(connection(fixture)).api.checkEnv()
    assert.equal(item(report, 'auth').status, 'neutral')
    assert.match(item(report, 'auth').detail, fixture.expected)
    assert.match(item(report, 'auth').detail, /未验证/)
  }
})

test('macOS 钥匙串未知为 neutral 而非硬门禁，缺少引擎仍要求显式安装', async () => {
  const config = connection({ env: {}, credential: 'missing', authMethod: 'none', oauthUnknown: true, gateway: '', gatewaySource: '未知' })
  const report = await environment(config, { platform: 'darwin' }).api.checkEnv()
  assert.equal(item(report, 'auth').status, 'neutral')
  assert.equal(item(report, 'auth').required, false)
  assert.match(item(report, 'auth').detail, /钥匙串.*不代表未登录.*无需重复登录/)
  assert.equal(report.ready, true)
  const absent = await environment(config, { platform: 'darwin', noClaude: true }).api.checkEnv()
  assert.equal(absent.ready, false)
  assert.equal(item(absent, 'claude').status, 'missing')
})

test('本地缺少凭据仅提示配置，不触发或强制重新登录', async () => {
  const report = await environment(connection({ env: {}, credential: 'missing', authMethod: 'none' })).api.checkEnv()
  assert.equal(item(report, 'auth').status, 'missing')
  assert.equal(item(report, 'auth').required, false)
  assert.match(item(report, 'auth').detail, /不必重复登录/)
  assert.equal(report.ready, true)
})

function loadStore(root) {
  const allowed = new Set(['node:fs', 'node:path'])
  const store = execute(storeCode, (id) => {
    if (id === 'electron') return { app: { getPath: (key) => { assert.equal(key, 'userData'); return root } }, safeStorage: { isEncryptionAvailable: () => false } }
    if (allowed.has(id)) return require(id)
    throw Error(`Unexpected store import ${id}`)
  }, { setTimeout, clearTimeout })
  store.initStore()
  return store
}
function storedFixture(raw) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-env-local-'))
  fs.mkdirSync(path.join(root, 'data'))
  if (raw !== undefined) fs.writeFileSync(path.join(root, 'data/settings.json'), JSON.stringify(raw))
  const tasks = { keep: { id: 'keep', cwd: '/fake/project', title: '保持任务', permissionMode: 'default', model: 'keep-model', ts: 1234 } }
  fs.writeFileSync(path.join(root, 'data/tasks.json'), JSON.stringify(tasks))
  const store = loadStore(root)
  const finish = () => { store.flushStore(); fs.rmSync(root, { recursive: true, force: true }) }
  return { root, store, tasks, finish, read: (name = 'settings') => JSON.parse(fs.readFileSync(path.join(root, `data/${name}.json`), 'utf8')) }
}

test('新安装和仅代理的旧存储默认 follow；迁移不触碰任务模型与其它元数据', () => {
  for (const raw of [undefined, {}, { proxy: 'http://127.0.0.1:7890' }, { apiBaseUrl: '', apiKeyEnc: '', extraEnv: '' }]) {
    const f = storedFixture(raw)
    try {
      assert.equal(f.store.getSettings().connectionMode, 'follow')
      assert.equal(f.store.getSettings().proxy, raw?.proxy || '')
      f.store.flushStore()
      assert.equal(f.read().connectionMode, 'follow')
      assert.deepEqual(f.read('tasks'), f.tasks)
    } finally { f.finish() }
  }
})

test('旧 apiBaseUrl、apiKeyEnc、extraEnv 任一有值都在合并默认值之前迁移 custom 并保留原文', () => {
  for (const raw of [
    { apiBaseUrl: 'https://old-gateway.example/v1' },
    { apiKeyEnc: 'enc:opaque-secret' },
    { extraEnv: 'ANTHROPIC_AUTH_TOKEN=opaque-fixture' },
    { apiBaseUrl: 'https://old-gateway.example', apiKeyEnc: 'b64:abc', extraEnv: '# existing\nANTHROPIC_MODEL=keep' }
  ]) {
    const f = storedFixture({ ...raw, defaultModel: 'existing-model', notifyOS: false })
    try {
      const settings = f.store.getSettings()
      assert.equal(settings.connectionMode, 'custom')
      for (const [key, value] of Object.entries(raw)) assert.equal(settings[key], value)
      assert.equal(settings.defaultModel, 'existing-model')
      assert.equal(settings.notifyOS, false)
      f.store.flushStore()
      assert.equal(f.read().connectionMode, 'custom')
      const reopened = loadStore(f.root)
      assert.equal(reopened.getSettings().connectionMode, 'custom')
      reopened.flushStore()
    } finally { f.finish() }
  }
})

test('明确 follow 优先于旧凭据；follow↔custom 保存和重载不会删除已有 Key 或 extraEnv', () => {
  const existing = { connectionMode: 'follow', apiBaseUrl: 'https://saved.example', apiKeyEnc: 'enc:saved', apiKeyKind: 'authToken', extraEnv: 'ANTHROPIC_MODEL=saved' }
  const f = storedFixture(existing)
  try {
    assert.equal(f.store.getSettings().connectionMode, 'follow')
    f.store.patchSettings({ connectionMode: 'custom' })
    f.store.patchSettings({ connectionMode: 'follow', proxy: 'http://proxy.example' })
    f.store.flushStore()
    for (const [key, value] of Object.entries(existing)) assert.equal(f.read()[key], value)
    const reopened = loadStore(f.root)
    assert.equal(reopened.getSettings().connectionMode, 'follow')
    assert.equal(reopened.getSettings().apiKeyEnc, existing.apiKeyEnc)
    reopened.flushStore()
  } finally { f.finish() }
})

function renderer(settingsExtra = {}, env = null) {
  const saved = [], messages = [], effects = [], calls = { login: 0, install: 0, check: 0, autoFix: 0 }
  let cursor = 0
  const slots = []
  const state = {
    settings: { ...defaults, ...settingsExtra }, settingsSection: null, env, envBusy: false, envLogs: [], app: { platform: 'darwin' },
    saveSettings: async (patch) => { saved.push(plain(patch)); state.settings = { ...state.settings, ...patch } },
    toast: (message) => messages.push(message),
    checkEnv: async () => { calls.check++; return env }, runAutoFix: async () => { calls.autoFix++ }
  }
  const useStore = (selector) => selector ? selector(state) : state
  useStore.setState = (patch) => Object.assign(state, patch)
  useStore.getState = () => state
  const react = {
    useState: (initial) => { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial; return [slots[index], (value) => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }] },
    useEffect: (effect) => { effects.push(effect) }, useRef: (current) => ({ current })
  }
  const jsx = (type, props) => ({ type, props: props || {} })
  const api = execute(rendererCode, (id) => {
    if (id === 'react') return react
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' }
    if (id === 'lucide-react' || id === './ui') return new Proxy({}, { get: (_, key) => String(key) })
    if (id === '@shared/types') return { MODE_OPTIONS: [] }
    if (id === '../store') return { useStore }
    if (id === '../utils') return { cx: (...values) => values.filter(Boolean).join(' '), homeShort: (value) => value, isBroadDir: () => false, baseName: (value) => value }
    if (id === './ModelSelect') return { ModelSelect: 'ModelSelect' }
    if (id === './Update') return { UpdateSettings: 'UpdateSettings' }
    if (id === './ConnectionTest') return { ConnectionTest: 'ConnectionTest' } // 独立真实面板由 connection-ui 全链路覆盖。
    if (id === '../api') return { api: { env: { login: async () => { calls.login++ }, installClaude: async () => { calls.install++ }, installGit: async () => { calls.install++ }, openTerminal: blocked('openTerminal') }, app: { openExternal: blocked('openExternal') } } }
    throw Error(`Unexpected renderer import ${id}`)
  })
  return { state, saved, messages, calls, effects, render: (name = 'SettingsDialog') => { cursor = 0; return api[name]() } }
}
function nodes(tree) {
  if (tree === undefined || tree === null || typeof tree === 'boolean') return []
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  if (typeof tree !== 'object') return []
  return [tree, ...nodes(tree.props?.children), ...nodes(tree.props?.footer), ...nodes(tree.props?.title)]
}
function text(tree) {
  if (tree === null || tree === undefined || typeof tree === 'boolean') return ''
  if (Array.isArray(tree)) return tree.map(text).join('')
  if (typeof tree !== 'object') return String(tree)
  return text(tree.props?.children) + text(tree.props?.footer) + text(tree.props?.title)
}
const button = (tree, label) => nodes(tree).find((node) => node.type === 'button' && text(node.props.children).trim() === label)
const modeControl = (tree) => nodes(tree).find((node) => node.type === 'Segmented' && node.props.options?.some((value) => value.value === 'follow'))

test('设置默认 follow 隐藏自定义地址、Key、extraEnv，但保留独立代理；仅切换不自动保存或登录', async () => {
  const h = renderer({ apiKeyEnc: 'enc:old', apiBaseUrl: 'https://saved.example', extraEnv: 'SECRET=fixture' })
  const tree = h.render()
  assert.equal(modeControl(tree).props.value, 'follow')
  assert.equal(nodes(tree).filter((node) => node.type === 'input' && node.props.type === 'password').length, 0)
  assert.equal(nodes(tree).filter((node) => node.type === 'textarea').length, 0)
  assert.ok(nodes(tree).find((node) => node.type === 'input' && node.props.placeholder.includes('7890')))
  assert.match(text(tree), /无需重新填 Key 或登录/)
  await button(tree, '保存').props.onClick()
  await new Promise(setImmediate) // The React handler intentionally discards saveNet's Promise.
  assert.deepEqual(h.saved[0], { connectionMode: 'follow', proxy: '', claudePath: '' })
  assert.equal(h.state.settings.apiKeyEnc, 'enc:old')
  assert.equal(h.state.settings.apiBaseUrl, 'https://saved.example')
  assert.match(h.messages[0], /空闲任务下次发送时更新；忙碌任务不会中断/)
  assert.deepEqual(h.calls, { login: 0, install: 0, check: 0, autoFix: 0 })
})

test('自定义编辑保存 mode、地址、Key 类型及 extraEnv；切回 follow 保存时不改写凭据', async () => {
  const h = renderer()
  let tree = h.render()
  modeControl(tree).props.onChange('custom')
  tree = h.render()
  assert.equal(h.saved.length, 0)
  const password = nodes(tree).find((node) => node.type === 'input' && node.props.type === 'password')
  password.props.onChange({ target: { value: 'NEW_FIXTURE_SECRET' } })
  nodes(tree).find((node) => node.type === 'input' && node.props.placeholder.startsWith('有效的')).props.onChange({ target: { value: ' https://custom.example/v1 ' } })
  nodes(tree).find((node) => node.type === 'textarea').props.onChange({ target: { value: 'ANTHROPIC_MODEL=local' } })
  nodes(tree).find((node) => node.type === 'Select' && node.props.items?.some((value) => value.value === 'authToken')).props.onChange('authToken')
  tree = h.render()
  await button(tree, '保存').props.onClick()
  assert.deepEqual(h.saved[0], { connectionMode: 'custom', proxy: '', claudePath: '', apiBaseUrl: 'https://custom.example/v1', extraEnv: 'ANTHROPIC_MODEL=local', apiKeyKind: 'authToken', apiKeyPlain: 'NEW_FIXTURE_SECRET' })
  tree = h.render()
  modeControl(tree).props.onChange('follow')
  tree = h.render()
  await button(tree, '保存').props.onClick()
  assert.deepEqual(h.saved[1], { connectionMode: 'follow', proxy: '', claudePath: '' })
  assert.deepEqual(h.calls, { login: 0, install: 0, check: 0, autoFix: 0 })
})

test('环境向导明确仅本地检查；已配置凭据不要求登录，缺少凭据只在用户点击后登录', async () => {
  const env = await environment().api.checkEnv()
  const configured = renderer({}, env)
  let tree = configured.render('EnvWizard')
  configured.effects.splice(0).forEach((effect) => effect())
  assert.match(text(tree), /仅做本地检查，不访问接口、不验证凭据或服务可用性/)
  assert.match(text(tree), /只有点击“测试连接”才发送 hi；安装或登录也只会在你明确点击后启动/)
  assert.match(text(tree), /“已配置”不代表“已验证”/)
  assert.equal(button(tree, '自行登录'), undefined)
  assert.equal(configured.calls.login, 0)
  const missingEnv = await environment(connection({ credential: 'missing', authMethod: 'none' })).api.checkEnv()
  const missing = renderer({}, missingEnv)
  tree = missing.render('EnvWizard')
  missing.effects.splice(0).forEach((effect) => effect())
  assert.equal(missing.calls.login, 0)
  assert.ok(button(tree, '自行登录'))
  await button(tree, '自行登录').props.onClick()
  assert.equal(missing.calls.login, 1)
  assert.equal(missing.calls.install, 0)
  assert.equal(missing.calls.autoFix, 0)
})
