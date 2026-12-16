import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { isDeliverable } from '../shared/deliverables'

const ignore = /^(?:node_modules|venv|__pycache__|coverage|Pods|DerivedData|Library|AppData|vendor|intermediates|[^/]+-unpacked|[^/]+\.app)$/i
const builds = /^(?:dist|out|build|target|release|releases|artifacts?)$/i
const noise = /^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|Thumbs\.db|~\$.*)$|\.(?:pyc|pyo|tsbuildinfo|swp|swo|tmp|crdownload|part)$|~$/i

/** 每轮结束时只走一遍。构建目录仅检查可能交付的文件，不为每个编译中间件读属性。 */
export async function scanChangedFiles(cwd: string, since: number, opts: { budgetMs?: number; max?: number } = {}): Promise<string[]> {
  const norm = resolve(cwd)
  if (!cwd || norm === resolve(homedir()) || norm === parse(norm).root) return []
  const deadline = Date.now() + (opts.budgetMs ?? 1500)
  const found: { path: string; time: number; output: boolean }[] = []
  let visited = 0
  const walk = async (dir: string, depth: number, buildDepth: number) => {
    if (depth > 6 || buildDepth > 5 || Date.now() >= deadline || visited >= 20000) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const priority: string[] = [], normal: string[] = []
    for (const e of entries) {
      if (Date.now() >= deadline || ++visited > 20000) return
      if (e.name.startsWith('.') || e.isSymbolicLink() || ignore.test(e.name)) continue
      const path = join(dir, e.name)
      if (e.isDirectory()) {
        if (buildDepth && /^(?:classes|cache|deps|obj|incremental|resources|generated|assets|static|debug|test-results)$/i.test(e.name)) continue
        if (builds.test(e.name) || /^(?:outputs?|exports?|packages|libs|deliverables?|交付|输出)$/i.test(e.name)) priority.push(path)
        else normal.push(path)
        continue
      }
      if (!e.isFile() || noise.test(e.name)) continue
      const output = isDeliverable(path, norm)
      if (buildDepth && !output) continue
      const st = await lstat(path).catch(() => null)
      if (st?.isFile() && Math.max(st.mtimeMs, st.birthtimeMs || 0) >= since) found.push({ path, time: st.mtimeMs, output })
    }
    for (const path of [...priority, ...normal]) {
      if (Date.now() >= deadline || visited >= 20000) break
      await walk(path, depth + 1, buildDepth ? buildDepth + 1 : Number(builds.test(parse(path).base)))
    }
  }
  await walk(norm, 0, 0)
  return found.sort((a, b) => Number(b.output) - Number(a.output) || b.time - a.time).slice(0, opts.max ?? 40).map(x => x.path)
}
