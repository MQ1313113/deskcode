import { Worker } from 'node:worker_threads'
import { createRequire } from 'node:module'

// 大 JSON 的单次 parse/stringify 不能靠每 N 行 setImmediate 时间切片。
// SDK 仅读本地文件，并与 JSON CPU worker 分离，冷任务恢复不占用近页解析队列。
const script = `
const { parentPort, workerData } = require('node:worker_threads');
if (workerData.configDir) process.env.CLAUDE_CONFIG_DIR = workerData.configDir;
// 此线程的权限边界是本地历史，连库的意外联网也明确拒绝。
require('node:net').Socket.prototype.connect = function () { throw new Error('本地历史worker禁止网络'); };
globalThis.fetch = function () { throw new Error('本地历史worker禁止fetch'); };
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
parentPort.on('message', async ({ id, operation, value, options, sdkPath }) => {
  try {
    let result;
    if (operation === 'parse') result = JSON.parse(value);
    else if (operation === 'stringify') result = JSON.stringify(value);
    else if (operation === 'canonical') result = canonical(value);
    else if (operation === 'restore') result = eval('(' + options.code + ')')(value.sessionId, value.rows, value.byId);
    else if (operation === 'session') {
      const sdk = await import(require('node:url').pathToFileURL(sdkPath).href);
      result = await sdk.getSessionMessages(value, options);
    } else throw new Error('未知本地历史操作');
    parentPort.postMessage({ id, result });
  } catch (error) { parentPort.postMessage({ id, error: String(error?.stack || error) }); }
});`
let sequence = 0
const workers = new Map<string, Worker>()
const pending = new Map<number, { worker: Worker; resolve(value: any): void; reject(error: Error): void }>()
const busy = (worker: Worker) => [...pending.values()].some(job => job.worker === worker)
function run(operation: string, value: any, options?: any, configDir?: string): Promise<any> {
  const lane = operation === 'session' ? 'session:' + (configDir ?? '') : 'json'
  let worker = workers.get(lane)
  if (!worker) {
    const current = new Worker(script, { eval: true, workerData: { configDir } })
    workers.set(lane, current); worker = current
    current.on('message', ({ id, result, error }) => {
      const job = pending.get(id)
      if (!job || job.worker !== current) return
      pending.delete(id)
      if (!busy(current)) current.unref()
      if (error) job.reject(new Error(error)); else job.resolve(result)
    })
    const fail = (error: Error) => {
      if (workers.get(lane) !== current) return
      workers.delete(lane)
      for (const [id, job] of pending) if (job.worker === current) { pending.delete(id); job.reject(error) }
    }
    current.on('error', fail)
    current.on('exit', code => fail(new Error(`历史后台线程退出 (${code})`)))
    current.unref()
  }
  const current = worker, id = ++sequence
  current.ref()
  return new Promise((resolve, reject) => {
    pending.set(id, { worker: current, resolve, reject })
    try {
      const sdkPath = operation === 'session' ? createRequire(__filename).resolve('@anthropic-ai/claude-agent-sdk') : undefined
      current.postMessage({ id, operation, value, options, sdkPath })
    } catch (error) {
      pending.delete(id)
      if (!busy(current)) current.unref()
      reject(error)
    }
  })
}
export const parseHistoryJSON = (text: string): Promise<any> => run('parse', text)
export const stringifyHistoryJSON = (value: any): Promise<string> => run('stringify', value)
export const canonicalHistoryJSON = (value: any): Promise<string> => run('canonical', value)
/** code 只接受本程序自包含恢复函数，不接受 IPC / 会话正文提供的代码。 */
export const restoreHistoryInBackground = (sessionId: string, rows: any[], byId: Map<string, any>, code: string): Promise<any[]> => run('restore', { sessionId, rows, byId }, { code })
/** SDK 的这个 API 仅读取本地会话文件；不创建 SDK Query，不启动 CLI。 */
export const readLocalSessionMessages = (sessionId: string, options: any, configDir?: string): Promise<any[]> => run('session', sessionId, options, configDir)
