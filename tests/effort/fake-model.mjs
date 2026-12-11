import http from 'node:http'
import { appendFileSync } from 'node:fs'
let seq = 0
export async function startFake(log) {
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', d => raw += d)
    req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw || '{}') } catch {}
      const item = { at:Date.now(), path:req.url, body }
      requests.push(item); appendFileSync(log,JSON.stringify(item)+'\n')
      if(req.url.startsWith('/v1/messages/count_tokens')) {res.writeHead(200,{'content-type':'application/json'});return res.end('{"input_tokens":100}')}
      const text = JSON.stringify((body.messages || []).filter(m=>m.role==='user').at(-1)?.content || '')
      const active = text.slice(Math.max(0,text.lastIndexOf('EFFORT_TEST ')))
      const fail = active.includes('EFFORT_CASE_FAIL')
      const delay = active.includes('EFFORT_CASE_SLOW') ? 2500 : 0
      const reply = () => {
        if(res.destroyed)return
        if(fail){res.writeHead(400,{'content-type':'application/json'});return res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'Local QA intentional model failure'}}))}
        const message={id:'msg_effort_'+(++seq),type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:100,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0}}
        const content=[{type:'text',text:'EFFORT_LOCAL_DONE'}]
        if(!body.stream){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({...message,content,stop_reason:'end_turn'}))}
        res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'})
        const send=(event,data)=>res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        send('message_start',{type:'message_start',message})
        send('content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}})
        send('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'EFFORT_LOCAL_DONE'}})
        send('content_block_stop',{type:'content_block_stop',index:0})
        send('message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}})
        send('message_stop',{type:'message_stop'});res.end()
      }
      if(delay)setTimeout(reply,delay);else reply()
    })
  })
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  return {url:`http://127.0.0.1:${server.address().port}`,requests,close:()=>new Promise(r=>server.close(r))}
}
