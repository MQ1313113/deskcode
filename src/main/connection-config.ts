import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface ConnectionConfig {
  /** 运行用环境，包含真实密钥和完整 URL；禁止直接用于日志、IPC 展示或持久化。 */
  env: Record<string, string>
  settingsModel: string
  /** 按合并顺序列出所有候选 settings 路径（包括尚不存在的文件）。 */
  files: string[]
  fingerprint: string
  /** 仅安全的 http(s) origin；云网关无法确认或 URL 非法时为空。 */
  gateway: string
  gatewaySource: string
  /** 仅表示认证来源已声明，不代表凭据有效、helper 成功或云端已登录。 */
  credential: 'configured' | 'missing' | 'conflict'
  authMethod: string
  issues: string[]
  notices: string[]
  apiKeyHelper: boolean
  cloud: boolean
  oauthConfigured: boolean
  /** macOS 钥匙串未读取，不能据文件缺失断言没有 OAuth。 */
  oauthUnknown: boolean
}

type JsonObject = Record<string, unknown>
const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value)
const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const relevantEnv = (key: string) => /^(ANTHROPIC_|CLAUDE_|AWS_|AMAZON_|GOOGLE_|GCLOUD_|GCP_|CLOUD_ML_|VERTEX_|AZURE_|FOUNDRY_|DISABLE_)/i.test(key)
  || /^(https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|node_extra_ca_certs)$/i.test(key)

/**
 * 零联网、零子进程、只读同步快照。遵循 models.ts 的本地 env 合并逻辑，
 * 不声称覆盖 CLI 的 managed settings、命令行参数、钥匙串等全部优先级。
 * 未读取 process.env；调用方须显式提供 buildSpawnEnv() 等得到的基础环境。
 */
export function resolveConnectionConfig(baseEnv: Record<string, string>, cwd?: string, overrides?: Record<string, string>): ConnectionConfig {
  const home = homedir()
  const workDir = resolve(cwd || home)
  const configDir = (env: Record<string, string>) => resolve(workDir, env.CLAUDE_CONFIG_DIR || join(home, '.claude'))
  // 入口目录只选择一次；settings.env 不触发递归加载另一组 settings。
  const userDir = configDir(baseEnv)
  const ancestors: string[] = []
  for (let dir = workDir; ; dir = dirname(dir)) {
    ancestors.unshift(dir)
    if (dirname(dir) === dir) break
  }
  const files = [...new Set([
    // 原生 user 源只有 settings.json；local 源位于项目的 .claude 目录。
    join(userDir, 'settings.json'),
    ...ancestors.flatMap((dir) => [join(dir, '.claude', 'settings.json'), join(dir, '.claude', 'settings.local.json')])
  ])]
  const env = { ...baseEnv }
  const issues: string[] = []
  const notices: string[] = []
  const hash = createHash('sha256')
  // 分帧，避免路径/值中的换行、分隔符造成同一输入序列的歧义。
  const frame = (value: unknown) => hash.update(JSON.stringify(value) + '\n')
  const hashEnv = (label: string, values: Record<string, string>) => frame([
    label, Object.keys(values).filter(relevantEnv).sort().map((key) => [key, values[key]])
  ])
  frame(['connection-config', 1, workDir, userDir])
  hashEnv('base-env', baseEnv)

  // 不包含文件内容、异常原文或字段值的诊断，防止 JSON 错误回显密钥。
  const readJson = (file: string, label: string): JsonObject | undefined => {
    frame(['file', file])
    let raw: Buffer
    try {
      raw = readFileSync(file)
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code
      frame(['read', code || 'unknown'])
      if (code !== 'ENOENT' && code !== 'ENOTDIR') issues.push(`${label}无法读取。`)
      return undefined
    }
    // 完整原始字节参与指纹，不依赖 mtime/size，也不输出或缓存原文。
    frame(['bytes', raw.length])
    hash.update(raw)
    hash.update('\n')
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'))
      if (object(parsed)) return parsed
      issues.push(`${label}必须是 JSON 对象。`)
    } catch {
      issues.push(`${label}不是有效 JSON。`)
    }
    return undefined
  }

  let settingsModel = ''
  let apiKeyHelper = false
  let baseSource = '基础环境变量 ANTHROPIC_BASE_URL'
  for (const [index, file] of files.entries()) {
    const label = `配置文件 #${index + 1}`
    const settings = readJson(file, label)
    if (!settings) continue
    if (Object.hasOwn(settings, 'env')) {
      if (!object(settings.env)) issues.push(`${label}的 env 必须是对象。`)
      else {
        let invalid = false
        for (const [key, value] of Object.entries(settings.env)) {
          if (typeof value !== 'string' && typeof value !== 'number') { invalid = true; continue }
          // defineProperty 也将 __proto__ 作为普通环境键，避免原型 setter。
          Object.defineProperty(env, key, { value: String(value), enumerable: true, configurable: true, writable: true })
          if (key === 'ANTHROPIC_BASE_URL') baseSource = file === join(userDir, 'settings.json') ? 'Claude 用户设置（CC Switch 可写入）' : 'Claude 项目设置（含本地覆盖）'
        }
        if (invalid) issues.push(`${label}的 env 含非字符串或数字值，已忽略这些值。`)
      }
    }
    if (Object.hasOwn(settings, 'model')) {
      if (present(settings.model)) settingsModel = settings.model.trim()
      else issues.push(`${label}的 model 必须是非空字符串。`)
    }
    if (Object.hasOwn(settings, 'apiKeyHelper')) {
      if (typeof settings.apiKeyHelper === 'string') apiKeyHelper = present(settings.apiKeyHelper)
      else issues.push(`${label}的 apiKeyHelper 必须是字符串。`)
    }
  }
  // 仅用于 DeskCode 自定义模式的显式覆盖；follow 模式不传入此层。
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      Object.defineProperty(env, key, { value, enumerable: true, configurable: true, writable: true })
    }
    if (Object.hasOwn(overrides, 'ANTHROPIC_BASE_URL')) baseSource = 'DeskCode 自定义'
    // 每个客户端显式变量都参与指纹，包括 MCP/helper 自定义凭据和 PATH。
    frame(['overrides', Object.keys(overrides).sort().map((key) => [key, overrides[key]])])
  }

  // 与 models.ts 一致，凭据路径跟随合并后的 CLAUDE_CONFIG_DIR，不读取其他目录。
  const credentialDir = configDir(env)
  frame(['credential-dir', credentialDir])
  const stored = readJson(join(credentialDir, '.credentials.json'), '本地凭据文件')
  const oauth = stored?.claudeAiOauth
  const fileOAuth = object(oauth) && (present(oauth.accessToken) || present(oauth.refreshToken))
  if (stored && Object.hasOwn(stored, 'claudeAiOauth') && !fileOAuth) issues.push('本地凭据文件中的 OAuth 配置无法确认。')
  const envOAuth = present(env.CLAUDE_CODE_OAUTH_TOKEN)
  const oauthConfigured = envOAuth || fileOAuth


  const cloudNames = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'] as const
  const enabledCloud = cloudNames.filter((key) => /^(1|true)$/i.test(env[key]?.trim() || ''))
  for (const key of cloudNames) {
    if (present(env[key]) && !/^(0|1|true|false)$/i.test(env[key].trim())) issues.push(`${key}不是可识别的布尔开关。`)
  }
  const cloud = enabledCloud.length > 0
  const methods: string[] = []
  if (present(env.ANTHROPIC_API_KEY)) methods.push('api_key')
  if (present(env.ANTHROPIC_AUTH_TOKEN)) methods.push('auth_token')
  if (envOAuth) methods.push('oauth_token')
  const oauthUnknown = process.platform === 'darwin' && !oauthConfigured && methods.length === 0 && !apiKeyHelper && !cloud
  // 缓存 OAuth 和 helper 是候选后备来源，不与显式 API 凭据制造虚假的冲突。
  const conflict = methods.length > 1 || enabledCloud.length > 1
  if (methods.length > 1) issues.push('同时配置了多种显式认证凭据，需确认使用哪一种。')
  if (enabledCloud.length > 1) issues.push('同时启用了多个云厂商模式，无法确认实际服务。')
  if (cloud) notices.push('云厂商模式仅确认本地开关，未验证云端凭据或实际网关。')
  if (apiKeyHelper) notices.push('apiKeyHelper 已配置但未执行，无法确认其返回的凭据。')
  if (oauthUnknown) notices.push('未从本地文件确认 OAuth；macOS 钥匙串未读取，状态未知。')

  let gateway = ''
  let gatewaySource = cloud ? '云厂商模式，实际网关未确认' : '未从本地配置确认（不回退官方）'
  const rawBase = env.ANTHROPIC_BASE_URL
  // 空字符串按未配置处理；空白或其他非法值必须报告，不能静默回退官方地址。
  if (rawBase !== undefined && rawBase !== '') {
    gatewaySource = baseSource
    try {
      const value = rawBase.trim()
      if (!/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) throw new Error('invalid URL')
      const url = new URL(value)
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.origin === 'null') throw new Error('invalid URL')
      // 路径本身也可能是 API key；不猜测敏感性，统一仅显示 origin。
      if (!cloud) gateway = url.origin
      else gatewaySource = '云厂商模式，实际网关未确认'
    } catch {
      issues.push('ANTHROPIC_BASE_URL 不是有效的 HTTP/HTTPS URL，未回退默认网关。')
      gatewaySource = `${baseSource}（无效 URL）`
    }
  }

  hashEnv('merged-env', env)
  frame(['resolved', settingsModel, apiKeyHelper, enabledCloud, process.platform])
  return {
    env, settingsModel, files, fingerprint: hash.digest('hex'), gateway, gatewaySource,
    credential: conflict ? 'conflict' : (methods.length || fileOAuth || apiKeyHelper || cloud) ? 'configured' : 'missing',
    authMethod: conflict ? 'conflict' : cloud ? 'third_party' : methods[0] || (fileOAuth ? 'oauth' : apiKeyHelper ? 'helper' : 'none'),
    issues, notices, apiKeyHelper, cloud, oauthConfigured, oauthUnknown
  }
}
