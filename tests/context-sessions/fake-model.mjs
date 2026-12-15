import http from 'node:http'
import { appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
let seq = 0
export const RISK403_TEXT = 'Failed to authenticate. API Error: 403 您的请求疑似不合理，偏离了正常客户端的请求行为，已触发我们的反滥用机制。 (request_ori_id: 11111111-2222-4333-8444-555555555555) (request id: 2026010100000000000000000000DemoRequest)'
const textOf = content => typeof content === 'string' ? content : (content || []).map(b => b?.text || (typeof b?.content === 'string' ? b.content : '')).join('\n')
export function classify(body) {
  const messages = body.messages || [], last = textOf(messages.filter(m => m.role === 'user').at(-1)?.content)
  const summary = /(?:Your task is to create a detailed summary|Produce a detailed summary|summarize the conversation|summarize this conversation|summary of the conversation|<summary>)/i.test(last)
  const specs = [...last.matchAll(/CTX_CASE (\{[^\n]*\})/g)].flatMap(m => { try { return [JSON.parse(m[1])] } catch { return [] } })
  const spec = specs.at(-1)
  return { summary, spec, last }
}
export async function startFake(log) {
  let bytes = 0; const risk403Sent = new Set()
  const server = http.createServer((req, res) => {
    let raw = '', tooLarge = false
    req.on('data', d => { raw += d; if (raw.length > 2 * 1024 * 1024) { tooLarge = true; req.destroy() } })
    req.on('end', () => {
      if (tooLarge) return
      let body = {}; try { body = JSON.parse(raw || '{}') } catch {}
      const { summary, spec, last } = classify(body)
      const row = JSON.stringify({ at: Date.now(), path: req.url, summary, spec, body }) + '\n'
      bytes += Buffer.byteLength(row)
      if (bytes > 24 * 1024 * 1024) { res.writeHead(507); res.end('Test request log budget exceeded'); return }
      appendFileSync(log, row)
      if (req.url.startsWith('/v1/messages/count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ input_tokens: Math.max(1, Math.ceil(raw.length / 4)) })) }
      if (!req.url.startsWith('/v1/messages')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}') }
      const reply = () => {
        if (res.destroyed) return
        if (spec?.kind === 'fail' && !summary) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'CTX_LOCAL_INTENTIONAL_FAILURE' } })) }
        if (spec?.kind === 'risk403' && !summary && !risk403Sent.has(spec.marker)) {
          risk403Sent.add(spec.marker)
          const errorBody = { type: 'error', error: { type: 'permission_error', message: RISK403_TEXT }, request_id: '2026010100000000000000000000DemoRequest' }
          appendFileSync(join(dirname(log), 'responses.jsonl'), JSON.stringify({ at: Date.now(), marker: spec.marker, status: 403, body: errorBody }) + '\n')
          res.writeHead(403, { 'content-type': 'application/json', 'request-id': '2026010100000000000000000000DemoRequest' }); return res.end(JSON.stringify(errorBody))
        }
        let content = [{ type: 'text', text: 'CTX_LOCAL_DONE ' + (spec?.marker || 'auxiliary') }], stop = 'end_turn'
        if (summary) {
          const markers = [...new Set(JSON.stringify(body.messages).match(/CTX_[A-Za-z0-9_]+/g) || [])].filter(m => !m.includes('CASE')).slice(0, 24)
          content = [{ type: 'text', text: '<summary>\nCTX_LOCAL_SUMMARY\nPrevious conversation markers: ' + markers.join(' ') + '\nPreserve the existing task folder and user settings. No external tools were run.\n</summary>' }]
        } else if (spec?.kind === 'approval') {
          const toolResults = (body.messages || []).flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'tool_result')
          if (!toolResults.length) { content = [{ type: 'tool_use', id: 'tool_ctx_' + (++seq), name: 'Write', input: { file_path: spec.file, content: 'CTX_APPROVAL_WRITTEN\n' } }]; stop = 'tool_use' }
        }
        const usage = { input_tokens: Math.max(100, Math.ceil(JSON.stringify(body.messages || []).length / 4)), output_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
        const message = { id: 'msg_ctx_' + (++seq), type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage }
        if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ...message, content, stop_reason: stop })) }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        send('message_start', { type: 'message_start', message })
        content.forEach((b, index) => {
          send('content_block_start', { type: 'content_block_start', index, content_block: b.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: b.id, name: b.name, input: {} } })
          send('content_block_delta', { type: 'content_block_delta', index, delta: b.type === 'text' ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } })
          send('content_block_stop', { type: 'content_block_stop', index })
        })
        send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 30 } })
        send('message_stop', { type: 'message_stop' }); res.end()
      }
      // Delay every native summary so acceptance, busy rejection and duplicate prevention can be observed.
      const timer = setTimeout(reply, summary || spec?.kind === 'slow' ? 1800 : 0)
      res.on('close', () => clearTimeout(timer))
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => { server.close(r); server.closeAllConnections() }) }
}
