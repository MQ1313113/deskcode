import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export function json(file, value) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2) + '\n') }
export function readJSON(file) { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }
export function lines(file) { return existsSync(file) ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean) : [] }
export async function until(fn, message, timeout = 20_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(100) }
  throw new Error(`等待超时：${message}`)
}
export function execute(exe, args, options = {}) {
  const child = spawn(exe, args, { cwd: repo, windowsHide: true, ...options })
  let stdout = '', stderr = ''
  child.stdout?.on('data', (b) => { stdout += b })
  child.stderr?.on('data', (b) => { stderr += b })
  const done = new Promise((res, rej) => {
    child.once('error', rej)
    child.once('close', (code, signal) => res({ code, signal, stdout, stderr }))
  })
  // 防止启动错误在测试清理之前形成未处理 rejection；done 仍会向调用者报错。
  done.catch(() => {})
  return { child, done }
}
export async function run(exe, args, options) {
  const p = execute(exe, args, options)
  const r = await p.done
  assert.equal(r.code, 0, `${exe} 失败（${r.code}）：${r.stderr}\n${r.stdout}`)
  return r
}
export function ps(script, env = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const effectiveEnv = env.DESKCODE_USERDATA ? env : { ...process.env, ...env }
  return execute('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { env: effectiveEnv })
}
export async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  // 只终止本测试创建的进程树，绝不按进程名称批量杀用户应用。
  await execute('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']).done.catch(() => {})
}
export function isolatedEnv(root, extra = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_/i.test(key)) delete env[key]
  }
  const home = join(root, '隔离用户')
  const userData = join(home, 'DeskCode 用户数据')
  for (const p of [home, userData, join(home, 'AppData', 'Roaming'), join(home, 'AppData', 'Local'), join(home, '.claude')]) mkdirSync(p, { recursive: true })
  return {
    ...env,
    USERPROFILE: home, HOME: home,
    // 真实 app 只看到系统工具，不复用用户全局 Claude/npm 可执行文件或登录配置。
    PATH: process.platform === 'win32' ? [join(env.SystemRoot || 'C:\\Windows', 'System32'), env.SystemRoot || 'C:\\Windows', join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0')].join(';') : env.PATH,
    APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), DESKCODE_USERDATA: userData,
    DESKCODE_UPDATE_DELAY_MS: '600000',
    DESKCODE_UPDATE_MIRRORS: 'http://127.0.0.1:9/',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    ...extra
  }
}
export function snapshot(root) {
  const result = {}
  function visit(dir, rel = '') {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = rel ? `${rel}/${entry.name}` : entry.name
      assert.ok(!entry.isSymbolicLink(), `测试安装目录不可含链接：${name}`)
      if (entry.isDirectory()) visit(join(dir, entry.name), name)
      else result[name] = createHash('sha256').update(readFileSync(join(dir, entry.name))).digest('hex')
    }
  }
  visit(root)
  return result
}
export function scratch(name) {
  const path = join(tmpdir(), `deskcode-win-regression-${process.pid}-${Date.now()}-${name}`)
  mkdirSync(path, { recursive: true })
  return path
}
export function removeScratch(root) {
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/')), '只允许清理系统临时目录')
  assert.ok(root.includes('deskcode-win-regression-'), '清理目录必须带本测试前缀')
  rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 })
}
