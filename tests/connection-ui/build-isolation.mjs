import assert from 'node:assert/strict'
import { resolve } from 'node:path'
export default function isolation(repo) {
  return { name: 'connection-ui-offline-sdk', enforce: 'pre', transform(code, id) {
    id = id.replaceAll('\\', '/')
    if (id === resolve(repo, 'src/main/models.ts').replaceAll('\\', '/')) {
      const marker = 'export async function listModels(options: { cwd?: string; force?: boolean } = {}): Promise<ModelList> {'
      assert.equal(code.split(marker).length, 2, 'models fixture contract changed')
      return code.replace(marker, marker + `\n  return { models: FALLBACK_MODELS, source: 'fallback', updatedAt: 0, cwd: resolve(options.cwd || homedir()), error: 'Connection UI test: capability probing intentionally disabled' }\n`)
    }
    if (id === resolve(repo, 'src/main/engine.ts').replaceAll('\\', '/')) {
      const marker = "export const loadSdk = (): Promise<Sdk> => (sdkPromise ??= import('@anthropic-ai/claude-agent-sdk'))"
      assert.equal(code.split(marker).length, 2, 'SDK isolation contract changed')
      // Only the SDK boundary changes. Production listTasks/connection-test/IPC still execute.
      const fixture = resolve(repo, 'tests/connection-ui/sdk-fixture.cjs')
      return code.replace(marker, `export const loadSdk = (): Promise<Sdk> => (sdkPromise ??= Promise.resolve(require(${JSON.stringify(fixture)})))`)
    }
  } }
}
