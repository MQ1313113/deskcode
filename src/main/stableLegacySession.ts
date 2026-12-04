import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import type { TaskMeta } from '@shared/types'

export interface LegacyTranscript { messages: any[]; resumable: boolean; reason: string; bytesRead: number }
/** Verified against sdk.mjs shipped in the actual v0.3.7 distribution; no SDK dependency. */
export function legacyProjectKey(cwd: string): string {
  const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  if (encoded.length <= 200) return encoded
  let hash = 0
  for (let n = 0; n < cwd.length; n++) hash = ((hash << 5) - hash + cwd.charCodeAt(n)) | 0
  return `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}`
}
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const MAX_TRANSCRIPT = 64 * 1024 * 1024
const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const key = (p: string) => process.platform === 'win32' ? normalize(p).toLowerCase() : normalize(p)

/** No readdir, shell, config-file reads, project discovery, or arbitrary terminal IDs. */
export function readRegisteredLegacyTranscript(meta: TaskMeta, configDirectory: string, historicalCwds: string[] = [], budget = MAX_TRANSCRIPT): LegacyTranscript {
  let bytesRead = 0
  const unavailable = (reason: string): LegacyTranscript => ({ messages: [], resumable: false, reason, bytesRead })
  if (!UUID.test(meta.id) || !isAbsolute(configDirectory)) return unavailable('invalid-reference')
  const cwdList = [...new Set([meta.cwd, meta.workDirFrom, meta.orphanFrom, ...historicalCwds].filter((p): p is string => typeof p === 'string' && isAbsolute(p) && !/[\u0000-\u001f\u007f]/.test(p)))].slice(0, 32)
  const cwdKeys = new Set(cwdList.map(key))
  const found: LegacyTranscript[] = []
  const triedFiles = new Set<string>()
  let missingReason = 'missing-transcript'
  for (const cwd of cwdList) {
    const encoded = legacyProjectKey(cwd)
    const file = join(configDirectory, 'projects', encoded, `${meta.id}.jsonl`)
    if (triedFiles.has(file)) continue
    triedFiles.add(file)
    let fd: number | undefined
    try {
      // Check the exact path only; do not follow configuration or transcript symlinks.
      for (let p = dirname(file); ; p = dirname(p)) {
        const st = lstatSync(p)
        if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('unsafe-transcript')
        if (dirname(p) === p) break
      }
      const st = lstatSync(file)
      if (!st.isFile() || st.isSymbolicLink()) throw new Error('unsafe-transcript')
      if (st.size > MAX_TRANSCRIPT) return unavailable('transcript-too-large')
      if (bytesRead + st.size > budget) return unavailable('transcript-budget-exhausted')
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const before = fstatSync(fd)
      const text = readFileSync(fd, 'utf8')
      bytesRead += Buffer.byteLength(text)
      const after = fstatSync(fd)
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('changing-transcript')
      const lines = text.split('\n')
      const nodes = new Map<string, any>()
      let partial = false
      let evidence = false
      let leaf: any
      for (let n = 0; n < lines.length; n++) {
        if (!lines[n].trim()) continue
        let raw: any
        try { raw = JSON.parse(lines[n]) } catch {
          // A crash can leave a partial last append. Recover the complete prefix for display,
          // but do not infer a resumable conversation from an incomplete transcript.
          if (n === lines.length - 1 && !text.endsWith('\n')) { partial = true; break }
          throw new Error('corrupt-transcript')
        }
        if (!record(raw)) throw new Error('corrupt-transcript')
        if (raw.sessionId !== undefined && raw.sessionId !== meta.id) throw new Error('session-mismatch')
        if (raw.cwd !== undefined && (typeof raw.cwd !== 'string' || !cwdKeys.has(key(raw.cwd)))) throw new Error('cwd-mismatch')
        if (raw.sessionId === meta.id && typeof raw.cwd === 'string' && cwdKeys.has(key(raw.cwd)) && !raw.isSidechain) evidence = true
        if (typeof raw.uuid !== 'string') continue
        if (nodes.has(raw.uuid)) {
          if (JSON.stringify(nodes.get(raw.uuid)) !== JSON.stringify(raw)) throw new Error('ambiguous-transcript')
          continue
        }
        nodes.set(raw.uuid, raw)
        if (!raw.isSidechain && !raw.isMeta && ['user', 'assistant'].includes(raw.type) && record(raw.message)) leaf = raw
        if (nodes.size > 100_000) throw new Error('oversized-transcript')
      }
      if (!evidence || !leaf) throw new Error('unverified-transcript')
      const chain: any[] = []
      const visited = new Set<string>()
      let incompleteChain = false
      while (leaf) {
        if (visited.has(leaf.uuid) || leaf.isSidechain) throw new Error('ambiguous-transcript')
        visited.add(leaf.uuid)
        if (!leaf.isMeta && !leaf.isCompactSummary && ['user', 'assistant'].includes(leaf.type) && record(leaf.message)) {
          chain.push({ type: leaf.type, uuid: leaf.uuid, session_id: meta.id, message: leaf.message, timestamp: leaf.timestamp, parent_tool_use_id: leaf.parent_tool_use_id ?? null, ...(leaf.toolUseResult === undefined ? {} : { tool_use_result: leaf.toolUseResult }) })
        }
        if (typeof leaf.parentUuid === 'string' && !nodes.has(leaf.parentUuid)) incompleteChain = true
        if (leaf.parentUuid !== null && typeof leaf.parentUuid !== 'string') incompleteChain = true
        leaf = typeof leaf.parentUuid === 'string' ? nodes.get(leaf.parentUuid) : undefined
      }
      chain.reverse()
      if (!chain.length) throw new Error('unverified-transcript')
      found.push({ messages: chain, resumable: !partial && !incompleteChain, reason: partial ? 'partial-transcript' : incompleteChain ? 'incomplete-parent-chain' : 'verified-transcript', bytesRead })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') missingReason = error instanceof Error && /^[a-z-]+$/.test(error.message) ? error.message : 'unreadable-transcript'
    } finally { if (fd !== undefined) closeSync(fd) }
  }
  if (found.length > 1) return unavailable('ambiguous-candidates')
  return found.length ? { ...found[0], bytesRead } : unavailable(missingReason)
}
