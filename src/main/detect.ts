// 从项目里识别可以作为服务运行的命令：package.json 脚本、docker compose、Makefile、Procfile、Django / FastAPI / Flask、Go
// 仅做有界静态识别；绝不执行项目脚本、加载模块、读取 shell 配置或自动启动服务。
import { closeSync, constants, existsSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { listServices } from './services'
import { projectKey, type DetectedService, type ServiceReady } from '@shared/services'

const isWin = process.platform === 'win32'
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'target', '.venv', 'venv', '__pycache__', '.cache', 'coverage', 'release', 'vendor', '.idea', '.vscode'])

const read = (p: string) => {
  let fd: number | undefined
  try {
    const st = lstatSync(p)
    if (!st.isFile() || st.isSymbolicLink() || st.size > 512 * 1024) return ''
    fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    return readFileSync(fd, 'utf8')
  } catch {
    return ''
  } finally { if (fd !== undefined) closeSync(fd) }
}
const isFile = (p: string) => {
  try {
    const st = lstatSync(p)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

/** 框架默认端口 */
const FRAMEWORKS: [RegExp, number][] = [
  [/\bvite\s+preview\b/, 4173],
  [/\bstorybook\b/, 6006],
  [/\bnext\b/, 3000],
  [/\bnuxt\b|\bnuxi\b/, 3000],
  [/\bastro\b/, 4321],
  [/\bremix\b/, 3000],
  [/\breact-scripts\s+start\b/, 3000],
  [/\bvue-cli-service\s+serve\b/, 8080],
  [/\bng\s+serve\b/, 4200],
  [/\bgatsby\s+develop\b/, 8000],
  [/\bwrangler\s+dev\b/, 8787],
  [/\bexpo\s+start\b/, 8081],
  [/\bparcel\b/, 1234],
  [/\bhttp-server\b/, 8080],
  [/\bdocusaurus\s+start\b/, 3000],
  [/\bvitepress\s+dev\b/, 5173],
  [/\bvite\b|\bsvelte-kit\s+dev\b/, 5173]
]
const SERVER_RE = /\b(vite|next|nuxt|nuxi|astro|remix|react-scripts\s+start|vue-cli-service\s+serve|ng\s+serve|gatsby\s+develop|webpack(-dev-server|\s+serve)|nodemon|tsx\s+watch|ts-node-dev|node\s+--watch|wrangler\s+dev|expo\s+start|parcel|http-server|serve\b|storybook|docusaurus\s+start|vitepress\s+dev|electron-vite\s+dev|nest\s+start|uvicorn|flask|gunicorn|rails\s+s|php\s+-S|hugo\s+server|jekyll\s+serve)\b/
const NAME_RE = /^(dev|start|serve|preview|watch|storybook|server|api|web|frontend|backend|start:dev|dev:[\w-]+|serve:[\w-]+|start:[\w-]+)$/
const NOT_SERVICE = /^(build|test|lint|format|typecheck|check|clean|prepare|postinstall|preinstall|release|deploy|publish|e2e|coverage)(:|$)/

function portOfScript(cmd: string): number | undefined {
  const m = /(?:--port[= ]|\s-p\s+|\bPORT=)(\d{2,5})\b/.exec(cmd)
  if (m) return Number(m[1])
  for (const [re, port] of FRAMEWORKS) if (re.test(cmd)) return port
  return undefined
}

function pmOf(dir: string, root: string): string {
  for (const d of [dir, root]) {
    if (existsSync(join(d, 'pnpm-lock.yaml'))) return 'pnpm'
    if (existsSync(join(d, 'yarn.lock'))) return 'yarn'
    if (existsSync(join(d, 'bun.lockb')) || existsSync(join(d, 'bun.lock'))) return 'bun'
  }
  return 'npm'
}
const runScript = (pm: string, name: string) => (pm === 'npm' ? (name === 'start' ? 'npm start' : `npm run ${name}`) : pm === 'bun' ? `bun run ${name}` : `${pm} ${name}`)

function readyFor(port?: number, delay = 3): ServiceReady {
  return port ? { kind: 'port', port } : { kind: 'delay', seconds: delay }
}

function fromPackageJson(dir: string, root: string, out: DetectedService[], label: string) {
  const raw = read(join(dir, 'package.json'))
  if (!raw) return
  let pkg: any
  try {
    pkg = JSON.parse(raw)
  } catch {
    return
  }
  const scripts: Record<string, string> = pkg?.scripts ?? {}
  const pm = pmOf(dir, root)
  for (const [name, cmd] of Object.entries(scripts)) {
    if (!/^[A-Za-z0-9_:.-]{1,128}$/.test(name) || typeof cmd !== 'string' || NOT_SERVICE.test(name) || /^(pre|post)/.test(name)) continue
    if (!NAME_RE.test(name) && !SERVER_RE.test(cmd)) continue
    if (/\bbuild\b/.test(cmd) && !SERVER_RE.test(cmd)) continue
    const port = portOfScript(cmd)
    const nice = name === 'dev' ? '开发服务器' : name === 'start' ? '启动' : name === 'preview' ? '预览' : name === 'storybook' ? 'Storybook' : name
    out.push({ key: `pkg:${dir}:${name}`, name: `${label ? label + ' ' : ''}${nice}`, command: runScript(pm, name), cwd: dir, ready: readyFor(port), source: `package.json · ${name}：${cmd.slice(0, 80)}`, exists: false })
  }
}

function fromCompose(dir: string, out: DetectedService[], label: string) {
  const file = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].find((f) => isFile(join(dir, f)))
  if (!file) return
  const text = read(join(dir, file))
  const lines = text.split(/\r?\n/)
  const services: { name: string; ports: number[] }[] = []
  let inServices = false
  let svcIndent = -1
  let cur: { name: string; ports: number[] } | null = null
  let inPorts = false
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      inServices = /^services\s*:/.test(line)
      cur = null
      continue
    }
    if (!inServices) continue
    if (svcIndent < 0) svcIndent = indent
    if (indent === svcIndent) {
      const m = /^\s*([\w.-]+)\s*:/.exec(line)
      if (m) {
        cur = { name: m[1], ports: [] }
        services.push(cur)
      }
      inPorts = false
      continue
    }
    if (!cur) continue
    if (/^\s*ports\s*:/.test(line)) {
      inPorts = true
      const inline = /\[(.*)\]/.exec(line)
      if (inline) for (const p of inline[1].split(',')) addPort(cur, p)
      continue
    }
    if (inPorts && /^\s*-\s*/.test(line)) addPort(cur, line.replace(/^\s*-\s*/, ''))
    else if (inPorts && /^\s*\w+\s*:/.test(line) && !/published|target/.test(line)) inPorts = false
    else if (inPorts) {
      const pub = /published\s*:\s*["']?(\d+)/.exec(line)
      if (pub) cur.ports.push(Number(pub[1]))
    }
  }
  const f = file === 'docker-compose.yml' || file === 'compose.yaml' || file === 'compose.yml' ? '' : ` -f ${file}`
  for (const s of services) {
    out.push({ key: `compose:${dir}:${s.name}`, name: `${label ? label + ' ' : ''}${s.name}`, command: `docker compose${f} up ${s.name}`, cwd: dir, ready: readyFor(s.ports[0], 5), source: `${file} · ${s.name}${s.ports.length ? ' · 端口 ' + s.ports.join(', ') : ''}`, exists: false })
  }
  if (services.length > 1) out.push({ key: `compose:${dir}:*`, name: `${label ? label + ' ' : ''}全部容器`, command: `docker compose${f} up`, cwd: dir, ready: { kind: 'delay', seconds: 8 }, source: `${file} · ${services.length} 个服务`, exists: false })
}
function addPort(cur: { ports: number[] }, spec: string) {
  const s = spec.replace(/["'\s]/g, '')
  const m = /^(?:[\d.]+:)?(\d+)(?:-\d+)?:\d+/.exec(s)
  if (m) cur.ports.push(Number(m[1]))
}

function fromMakefile(dir: string, out: DetectedService[], label: string) {
  const text = read(join(dir, 'Makefile')) || read(join(dir, 'makefile'))
  if (!text) return
  for (const m of text.matchAll(/^(run|dev|serve|server|start|up|watch)\s*:(?!=)/gm)) {
    out.push({ key: `make:${dir}:${m[1]}`, name: `${label ? label + ' ' : ''}make ${m[1]}`, command: `make ${m[1]}`, cwd: dir, ready: { kind: 'delay', seconds: 3 }, source: `Makefile · ${m[1]}`, exists: false })
  }
}

function fromProcfile(dir: string, out: DetectedService[], label: string) {
  const text = read(join(dir, 'Procfile'))
  if (!text) return
  for (const line of text.split(/\r?\n/)) {
    const m = /^([\w-]+)\s*:\s*(.+)$/.exec(line.trim())
    if (!m) continue
    out.push({ key: `proc:${dir}:${m[1]}`, name: `${label ? label + ' ' : ''}${m[1]}`, command: m[2].replace(/\$PORT\b/g, '5000'), cwd: dir, ready: readyFor(portOfScript(m[2]) ?? (/\$PORT/.test(m[2]) ? 5000 : undefined)), source: `Procfile · ${m[1]}`, exists: false })
  }
}

function pythonOf(dir: string, root: string): string {
  for (const d of [dir, root]) {
    for (const v of ['.venv', 'venv', 'env']) {
      const p = isWin ? join(d, v, 'Scripts', 'python.exe') : join(d, v, 'bin', 'python')
      if (isFile(p)) return `"${p}"`
    }
  }
  return isWin ? 'python' : 'python3'
}

function fromPython(dir: string, root: string, out: DetectedService[], label: string) {
  const py = pythonOf(dir, root)
  if (isFile(join(dir, 'manage.py')) && /django/i.test(read(join(dir, 'manage.py')))) {
    out.push({ key: `django:${dir}`, name: `${label ? label + ' ' : ''}Django`, command: `${py} manage.py runserver 8000`, cwd: dir, ready: { kind: 'port', port: 8000 }, source: 'manage.py · runserver', exists: false })
  }
  for (const rel of ['main.py', 'app.py', 'server.py', join('app', 'main.py'), join('src', 'main.py'), 'api.py']) {
    const text = read(join(dir, rel))
    if (!text) continue
    const mod = rel.replace(/\.py$/, '').split(/[\\/]/).join('.')
    const fast = /(\w+)\s*=\s*FastAPI\(/.exec(text)
    if (fast) {
      out.push({ key: `fastapi:${dir}:${rel}`, name: `${label ? label + ' ' : ''}API 服务`, command: `${py} -m uvicorn ${mod}:${fast[1]} --reload --port 8000`, cwd: dir, ready: { kind: 'port', port: 8000 }, source: `${rel} · FastAPI`, exists: false })
      break
    }
    const flask = /(\w+)\s*=\s*Flask\(/.exec(text)
    if (flask) {
      out.push({ key: `flask:${dir}:${rel}`, name: `${label ? label + ' ' : ''}Flask`, command: `${py} -m flask --app ${mod} run --port 5000`, cwd: dir, ready: { kind: 'port', port: 5000 }, source: `${rel} · Flask`, exists: false })
      break
    }
  }
}

function fromGo(dir: string, out: DetectedService[], label: string) {
  if (!isFile(join(dir, 'go.mod'))) return
  const main = read(join(dir, 'main.go'))
  if (!/ListenAndServe|gin\.Default|echo\.New|fiber\.New/.test(main)) return
  const port = Number(/":(\d{2,5})"/.exec(main)?.[1]) || undefined
  out.push({ key: `go:${dir}`, name: `${label ? label + ' ' : ''}go run`, command: 'go run .', cwd: dir, ready: readyFor(port, 5), source: 'main.go · HTTP 服务', exists: false })
}

function scanDir(dir: string, root: string, out: DetectedService[], label: string) {
  fromPackageJson(dir, root, out, label)
  fromCompose(dir, out, label)
  fromMakefile(dir, out, label)
  fromProcfile(dir, out, label)
  fromPython(dir, root, out, label)
  fromGo(dir, out, label)
}

export function detectServices(cwd: string): DetectedService[] {
  const out: DetectedService[] = []
  if (!cwd || !isAbsolute(cwd)) return out
  try { const st = lstatSync(cwd); if (!st.isDirectory() || st.isSymbolicLink()) return out } catch { return out }
  scanDir(cwd, cwd, out, '')
  // 再看一层子目录（前后端分开放的项目很常见：web/、api/、frontend/、backend/、apps/*）
  let names: string[] = []
  try {
    names = readdirSync(cwd)
  } catch {
    /* ignore */
  }
  const dirs: string[] = []
  for (const n of names.slice(0, 200)) {
    if (SKIP.has(n) || n.startsWith('.')) continue
    const full = join(cwd, n)
    try {
      const st = lstatSync(full)
      if (!st.isDirectory() || st.isSymbolicLink()) continue
    } catch {
      continue
    }
    if (n === 'apps' || n === 'packages' || n === 'services') {
      try {
        for (const k of readdirSync(full).slice(0, 200)) {
          const st = lstatSync(join(full, k))
          if (!k.startsWith('.') && st.isDirectory() && !st.isSymbolicLink()) dirs.push(join(full, k))
        }
      } catch {
        /* ignore */
      }
    } else dirs.push(full)
  }
  for (const d of dirs.slice(0, 40)) scanDir(d, cwd, out, basename(d))
  // 标记已添加过的
  const key = projectKey(cwd)
  const existing = listServices().filter((s) => s.project === key)
  for (const d of out) d.exists = existing.some((s) => s.command === d.command && projectKey(s.cwd) === projectKey(d.cwd))
  // 去重（同目录同命令）
  const seen = new Set<string>()
  return out.filter((d) => {
    const k = d.cwd + '\n' + d.command
    if (seen.has(k)) return false
    seen.add(k)
    return true
  }).map((d) => ({ ...d, source: d.cwd === cwd ? d.source : `${relative(cwd, d.cwd)}/ · ${d.source}` }))
}
