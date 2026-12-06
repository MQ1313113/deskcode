import http from 'node:http'
import { appendFileSync } from 'node:fs'
let seq = 0
export async function startFake(log) {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', d => raw += d)
    req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw || '{}') } catch {}
      if (req.url.startsWith('/v1/messages/count_tokens')) { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"input_tokens":100}') }
      const msgs = body.messages || []
      let spec = { kind: 'text' }, at = -1
      for (let i = msgs.length - 1; i >= 0; i--) {
        const c = msgs[i].content
        const text = typeof c === 'string' ? c : (c || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
        const m = /QC_CASE (\{[^\n]+\})/.exec(text)
        if (m && msgs[i].role === 'user' && !(Array.isArray(c) && c.some(b => b.type === 'tool_result'))) { spec = JSON.parse(m[1]); at = i; break }
      }
      const after = msgs.slice(at + 1)
      const step = after.filter(m => m.role === 'assistant').length
      const results = after.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'tool_result')
      const toolNames = (body.tools || []).map(t => t.name)
      const main = toolNames.includes('Read') && toolNames.includes('Edit')
      let blocks = [{type:'text',text: main ? 'QC_DONE' : '{"title":"权限测试"}'}]
      if (main && spec.kind === 'edit' && step === 0) blocks = [{type:'tool_use', name:'Read', input:{file_path:spec.file}}]
      if (main && spec.kind === 'edit' && step === 1) blocks = [{type:'tool_use', name:'Edit', input:{file_path:spec.file,old_string:spec.old,new_string:spec.next}}]
      if (main && spec.kind === 'tool' && step === 0) blocks = [{type:'tool_use',name:spec.name,input:spec.input}]
      appendFileSync(log, JSON.stringify({at:Date.now(),path:req.url,main,spec,step,tools:toolNames,results,emitted:blocks})+'\n')
      const message = {id:'msg_qc_'+(++seq),type:'message',role:'assistant',model:body.model || 'claude-sonnet-4-5',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:100,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0}}
      if (!body.stream) {res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({...message,content:blocks,stop_reason:'end_turn'}))}
      res.writeHead(200, {'content-type':'text/event-stream','cache-control':'no-cache'})
      const send = (event,data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      send('message_start',{type:'message_start',message})
      blocks.forEach((b,index) => {
        if (b.type === 'text') { send('content_block_start',{type:'content_block_start',index,content_block:{type:'text',text:''}}); send('content_block_delta',{type:'content_block_delta',index,delta:{type:'text_delta',text:b.text}}) }
        else {send('content_block_start',{type:'content_block_start',index,content_block:{type:'tool_use',id:'toolu_qc_'+(++seq),name:b.name,input:{}}});send('content_block_delta',{type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json:JSON.stringify(b.input)}})}
        send('content_block_stop',{type:'content_block_stop',index})
      })
      send('message_delta',{type:'message_delta',delta:{stop_reason:blocks.some(b=>b.type==='tool_use')?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:25}})
      send('message_stop',{type:'message_stop'});res.end()
    })
  })
  await new Promise(r => server.listen(0,'127.0.0.1',r))
  return { url:`http://127.0.0.1:${server.address().port}`, close:()=>new Promise(r=>server.close(r)) }
}
