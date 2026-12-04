'use strict'
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { execFileSync } = require('node:child_process')
const os = require('node:os')
const root = path.resolve(__dirname, '../..')
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-claude-unit-'))
process.on('exit', () => fs.rmSync(output, { recursive: true, force: true }))
execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--target', 'ES2022', '--module', 'Node16', '--moduleResolution', 'Node16', '--skipLibCheck', '--strict', '--types', 'node', '--rootDir', 'src', '--outDir', output, 'src/main/claudeDiscovery.ts', 'src/main/claudeLogin.ts'], { cwd: root, stdio: 'pipe' })

/** Entire filesystem/process boundary is fake. No CLI, shell, browser or network runs. */
module.exports = function fixture(options = {}) {
  const platform = options.platform || 'darwin'
  const files = new Map(options.files || [])
  const links = new Map(options.links || [])
  const calls = []
  const children = []
  const timers = new Set()
  const root = path.resolve(__dirname, '../..')
  const home = platform === 'win32' ? 'C:\\Users\\me' : '/Users/me'
  const cwd = options.cwd || (platform === 'win32' ? 'C:\\project' : '/project')
  const native = new Set([home, cwd, '/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'])
  let clock = 0
  const canonical = (file) => links.get(file) || file
  const item = (file) => {
    const name = canonical(file)
    if (!files.has(name) && !native.has(name)) throw Error('ENOENT')
    return files.has(name) ? files.get(name) : []
  }
  const fakeFs = {
    constants: { F_OK: 0, X_OK: 1 },
    statSync(file) { const value = item(file); calls.push(['stat', file]); return { isFile: () => !Array.isArray(value), isDirectory: () => Array.isArray(value) } },
    lstatSync(file) { const value = item(file); calls.push(['lstat', file]); return { isFile: () => !Array.isArray(value), isSymbolicLink: () => links.has(file), size: Buffer.byteLength(String(value)) } },
    accessSync(file) { calls.push(['access', file]); item(file) },
    realpathSync(file) { item(file); calls.push(['realpath', file]); return canonical(file) },
    readdirSync(file) { calls.push(['readdir', file]); return item(file) },
    readFileSync(file) { calls.push(['read', file]); return item(file) },
    openSync(file) { calls.push(['open', file]); item(file); return file }, closeSync() {},
    readSync(file, buffer) { const value = Buffer.from(String(item(file))); value.copy(buffer); return Math.min(value.length, buffer.length) }
  }
  function timer(callback, ms) {
    const record = { callback, ms, unref() { return this } }
    timers.add(record)
    return record
  }
  const processMock = {
    platform, env: { PATH: '/usr/bin:/bin', ...options.env }, cwd: () => cwd,
    kill(pid, signal) { calls.push(['killGroup', pid, signal]) }
  }
  const childProcess = { spawn(executable, args, opts) {
    calls.push(['spawn', executable, Array.from(args), opts])
    if (options.throwSpawn) throw Error('do-not-leak-token')
    const child = new EventEmitter()
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    child.pid = 1000 + children.length
    child.kill = (signal) => { calls.push(['kill', child.pid, signal]); return true }
    children.push(child)
    if (options.onSpawn) queueMicrotask(() => options.onSpawn(child, executable, Array.from(args), opts))
    return child
  } }
  const loaded = new Map()
  function load(name) {
    if (loaded.has(name)) return loaded.get(name)
    const exports = {}
    loaded.set(name, exports)
    const compiled = fs.readFileSync(path.join(output, 'main', name + '.js'), 'utf8')
    const modules = { 'node:fs': fakeFs, 'node:os': { homedir: () => home }, 'node:path': path, 'node:child_process': childProcess }
    class ClockDate extends Date { static now() { return clock } }
    vm.runInNewContext(compiled, {
      exports, Buffer, URL, process: processMock, Date: ClockDate, queueMicrotask,
      setTimeout: timer, clearTimeout: (record) => timers.delete(record),
      require(name) {
        if (name.startsWith('./')) return load(name.slice(2))
        if (Object.hasOwn(modules, name)) return modules[name]
        throw Error('Blocked module: ' + name)
      }
    }, { filename: name + '.js' })
    return exports
  }
  return {
    files, links, calls, children, timers, home, cwd, process: processMock, load,
    expire(ms) {
      clock += ms
      for (const record of [...timers]) if (record.ms <= ms) { timers.delete(record); record.callback() }
    },
    finish(child, text = '2.1.335 (Claude Code)\n', code = 0, signal = null) {
      if (text) child.stdout.emit('data', Buffer.from(text))
      child.emit('close', code, signal)
    }
  }
}
