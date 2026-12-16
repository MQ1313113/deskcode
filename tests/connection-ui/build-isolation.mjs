import assert from 'node:assert/strict'
import { resolve } from 'node:path'
export default function isolation(repo) {
  return { name: 'connection-ui-offline-models-only', enforce: 'pre', transform(code, id) {
    id = id.replaceAll('\\', '/')
    if (id === resolve(repo, 'src/main/models.ts').replaceAll('\\', '/')) {
      const marker = 'export async function listModels(options: { cwd?: string; force?: boolean } = {}): Promise<ModelList> {'
      assert.equal(code.split(marker).length, 2, 'models fixture contract changed')
      return code.replace(marker, marker + `\n  return { models: FALLBACK_MODELS, source: 'fallback', updatedAt: 0, cwd: resolve(options.cwd || homedir()), error: 'Connection UI test: capability probing intentionally disabled' }\n`)
    }
    if (id === resolve(repo, 'src/main/engine.ts').replaceAll('\\', '/')) {
      const marker = "export const loadSdk = (): Promise<Sdk> => (sdkPromise ??= import('@anthropic-ai/claude-agent-sdk'))"
      assert.equal(code.split(marker).length, 2, 'SDK isolation contract changed')
      const listing = 'export async function listTasks(): Promise<TaskListItem[]> {\n  const sdk = await loadSdk()'
      assert.equal(code.split(listing).length, 2, 'Offline session metadata contract changed')
      code = code.replace(listing, 'export async function listTasks(): Promise<TaskListItem[]> {\n  const sdk = { listSessions: async () => [] }')
      return code.replace(marker, `export const loadSdk = (): Promise<Sdk> => { require('node:fs').appendFileSync(require('node:path').join(process.env.DC_LAYOUT_REPORT_DIR!, 'events.jsonl'), JSON.stringify({ kind: 'forbidden-sdk-load' }) + '\\n'); throw new Error('SDK forbidden in connection UI regression'); }`)
    }
  } }
}
