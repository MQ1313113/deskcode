// 模拟 Anthropic Messages API（流式），用于在没有真实账号的环境里端到端测试：
//   ANTHROPIC_BASE_URL=http://127.0.0.1:8787 ANTHROPIC_API_KEY=sk-ant-fake
// 根据用户提示词里的关键词，脚本化地返回：文本 / 思考 / 工具调用（Read、Edit、Bash、TodoWrite、AskUserQuestion、ExitPlanMode）。
import http from 'node:http'
import fs from 'node:fs'

const PORT = Number(process.env.FAKE_PORT || 8787)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let counter = 0
const id = (p) => `${p}_${Date.now().toString(36)}${(counter++).toString(36)}`

function lastHumanText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'user') continue
    const c = m.content
    if (typeof c === 'string') return c
    // Claude Code 会把 CLAUDE.md 等内容作为 <system-reminder> 文本块放在用户消息前面：不算用户说的话
    const t = (c || []).filter((b) => b.type === 'text' && !String(b.text || '').trim().startsWith('<system-reminder>')).map((b) => b.text).join('\n')
    if (t && !(c || []).some((b) => b.type === 'tool_result')) return t
  }
  return ''
}

/** 当前人类提示之后已经发生了几轮工具往返 */
function stepOf(messages) {
  let idx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'user' && (typeof m.content === 'string' || !(m.content || []).some((b) => b.type === 'tool_result'))) {
      // 忽略系统提醒类的纯文本（以 <system-reminder> 开头）
      const t = typeof m.content === 'string' ? m.content : (m.content || []).map((b) => b.text || '').join('')
      if (t.trim().startsWith('<system-reminder>') && i > 0) continue
      idx = i
      break
    }
  }
  return messages.slice(idx + 1).filter((m) => m.role === 'assistant').length
}

function cwdOf(body) {
  const s = JSON.stringify(body.system || '') + JSON.stringify(body.messages || '')
  const m = /Primary working directory: ([^\\\n"]+)/.exec(s) || /working directory[^/]*?(\/[\w\-./ ]+)/i.exec(s)
  return m ? m[1].trim() : process.cwd()
}

const md = `好的，我已经完成了修改。下面是这次改动的小结：

## 改动内容

1. 把 \`greet()\` 的问候语改成了中文
2. 补充了一个简单的参数校验
3. 运行了 \`ls\` 确认文件都在

\`\`\`ts
export function greet(name: string) {
  if (!name) throw new Error('name 不能为空')
  return \`你好，\${name}！\`
}
\`\`\`

| 文件 | 说明 |
| --- | --- |
| \`hello.ts\` | 入口函数 |
| \`README.md\` | 无需改动 |

如果还想加单元测试，告诉我即可。`

function script(body) {
  const messages = body.messages || []
  const prompt = lastHumanText(messages)
  const step = stepOf(messages)
  const cwd = cwdOf(body)
  const file = `${cwd}/hello.ts`
  // 测试记忆隔离：让 Claude 往指定的记忆文件夹写一份文件
  const wm = /写记忆\s+(\S+)/.exec(prompt)
  if (wm) {
    if (step === 0) return [{ type: 'text', text: '好的，我把它记下来。' }, { type: 'tool_use', name: 'Write', input: { file_path: `${wm[1].replace(/\/+$/, '')}/note_test.md`, content: '# 记忆\n\n测试写入。\n' } }]
    return [{ type: 'text', text: '处理完成。' }]
  }

  if (/标题|title/i.test(prompt) && !/重构|写文件/.test(prompt) && body.system && JSON.stringify(body.system).includes('title')) {
    return [{ type: 'text', text: '示例标题' }]
  }
  // 附件：消息里带 <deskcode-attachments> 块时，先读第一个附件（工作目录之外的文件也应被自动放行），再汇报看到了哪些文件
  const att = /<deskcode-attachments>([\s\S]*?)<\/deskcode-attachments>/.exec(prompt)
  if (att) {
    const files = att[1].split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).replace(/ \((folder|image, also attached inline above)\)$/, ''))
    const first = files.find((f) => !/\.(xlsx|xls|docx|pptx|zip)$/i.test(f) && !att[1].includes(`${f} (folder)`))
    if (step === 0 && first) return [{ type: 'text', text: `收到 ${files.length} 个附件，我先看一下 ${first.split('/').pop()}。` }, { type: 'tool_use', name: 'Read', input: { file_path: first } }]
    const tr = (body.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result')
    const last = tr[tr.length - 1]
    const out = last ? (typeof last.content === 'string' ? last.content : (last.content || []).map((b) => b.text || '').join('')) : ''
    const head = out.split('\n').slice(0, 3).map((l) => l.replace(/^\s*\d+[→\t]/, '')).join(' / ').slice(0, 160)
    return [{ type: 'text', text: `已读取附件。共 ${files.length} 个：\n\n${files.map((f) => `- \`${f}\``).join('\n')}\n\n${last ? (last.is_error ? `读取失败：${out.slice(0, 160)}` : `第一个文件开头：${head}`) : ''}\n\n（模拟回复）` }]
  }
  // 批量：父任务并行发起 4 个子代理，每个子代理各自要运行一条需要审批的 Bash（复现“多个审批卡片同时出现”）
  const BATCH_CMDS = [
    ['Inspect git and zip contents', `cd "${cwd}"; git -C 睡姿算法 log --oneline -20 2>&1 | head; git -C 睡姿算法 status --short | head; ls -la archive/codex-workspaces/2026-11-25/睡姿算法/; unzip -l archive/codex-workspaces/2026-11-25/睡姿算法/backup.zip | tail -20`],
    ['Extract all user messages', `cd "${cwd}/archive/codex-transcripts"; grep -n "===== \\[.*USER" 璇玑-MINI.md | awk -F: '{print $1}' > /tmp/u.txt; for l in $(cat /tmp/u.txt); do sed -n "\${l},$((l+1))p" 璇玑-MINI.md; done | head -200`],
    ['Size of transcripts and workspaces', `cd "${cwd}"; wc -c archive/codex-transcripts/Lab.md archive/codex-transcripts/国内WIFI指令下发SDK.md; ls -la Lab算法 workspace SDK封装; for d in archive/codex-workspaces/2026-11-19/* archive/codex-workspaces/2026-10-13/bang; do echo "== $d"; ls -la "$d" | head -8; done`],
    ['Peek at head of a transcript', `cd "${cwd}/archive/codex-transcripts"; head -60 璇玑___人体感知引擎.md | grep -v '^$' | cut -c1-200`]
  ]
  const sub = /子检查\s*(\d)/.exec(prompt)
  if (sub) {
    if (step === 0) {
      const [d, c] = BATCH_CMDS[(Number(sub[1]) - 1) % BATCH_CMDS.length]
      return [{ type: 'tool_use', name: 'Bash', input: { description: d, command: c } }]
    }
    return [{ type: 'text', text: `子检查 ${sub[1]} 完成。` }]
  }
  if (/批量|parallel/i.test(prompt)) {
    if (step === 0)
      return [
        { type: 'text', text: '我会并行派出 4 个子代理分别检查，请逐项确认。' },
        ...[1, 2, 3, 4].map((n) => ({ type: 'tool_use', name: 'Agent', input: { description: `子检查 ${n}`, subagent_type: 'general-purpose', prompt: `子检查 ${n}：运行第 ${n} 条检查命令并汇报。` } }))
      ]
    return [{ type: 'text', text: '四项检查都已完成。（模拟回复）' }]
  }
  // 长内容：复现“确认内容很多时，允许 / 拒绝按钮被挤到可视区域外”
  if (/长命令/.test(prompt)) {
    if (step === 0) {
      const lines = Array.from({ length: 46 }, (_, i) => `s=s.replace('第 ${i + 1} 段旧文案：这里是一行很长的说明文字，用来把命令撑得足够长', '第 ${i + 1} 段新文案：归并到本目录（不含 build/、toolchain、venv、交付 zip）')`)
      return [{ type: 'tool_use', name: 'Bash', input: { description: 'Update CLAUDE.md sections 5 and 7', command: `cd /Users/demo/Documents/Claude\\ Code/感知算法; python3 - <<'EOF'\np='CLAUDE.md';s=open(p,encoding='utf-8').read()\n${lines.join('\n')}\nopen(p,'w',encoding='utf-8').write(s)\nEOF` } }]
    }
    return [{ type: 'text', text: '已更新。（模拟回复）' }]
  }
  if (/长计划/.test(prompt)) {
    if (step === 0) {
      const plan = '## 迁移方案\n\n' + Array.from({ length: 22 }, (_, i) => `${i + 1}. 第 ${i + 1} 步：把对应模块拆分、补测试并更新文档，保证每一步都可回滚。`).join('\n')
      return [{ type: 'tool_use', name: 'ExitPlanMode', input: { plan } }]
    }
    return [{ type: 'text', text: '计划已确认。（模拟回复）' }]
  }
  if (/长提问/.test(prompt)) {
    if (step === 0) {
      const qs = [1, 2, 3, 4].map((n) => ({ question: `第 ${n} 个问题：你希望怎么处理第 ${n} 类文件？`, header: `问题${n}`, multiSelect: n % 2 === 0, options: [1, 2, 3].map((k) => ({ label: `方案 ${n}-${k}`, description: `方案 ${n}-${k} 的说明：这是一段比较长的描述，用来撑高卡片。` })) }))
      return [{ type: 'tool_use', name: 'AskUserQuestion', input: { questions: qs } }]
    }
    return [{ type: 'text', text: '收到。（模拟回复）' }]
  }
  // 服务面板：Claude 通过 deskcode 的 service_add 工具添加并启动一个长期运行的服务
  if (/起服务|启动开发服务器|dev server/i.test(prompt)) {
    const port = Number(process.env.FAKE_SVC_PORT || 5199)
    const js = `const h=require('http');let n=0;console.error('Warning: option --legacy is deprecated');h.createServer((q,s)=>{n++;console.log('GET '+q.url+' #'+n);s.end('hello '+n)}).listen(${port},()=>console.log('  Local:   http://localhost:${port}/'));setInterval(()=>console.log('tick '+n),4000);process.stdin.on('data',d=>console.log('stdin> '+String(d).trim()));process.on('SIGINT',()=>{console.log('got SIGINT, bye');process.exit(0)})`
    if (step === 0) return [{ type: 'text', text: '这是一个需要一直运行的开发服务器，我把它加到服务面板里。' }, { type: 'tool_use', name: 'mcp__deskcode__service_add', input: { name: 'Web 开发服务器', command: `node -e "${js}"`, port, env: { NODE_ENV: 'development' } } }]
    return [{ type: 'text', text: `开发服务器已经在服务面板里运行：http://localhost:${port}/ 。之后可以在右侧「服务」里一键停止或重启。` }]
  }
  if (/崩溃服务|crash service/i.test(prompt)) {
    const js = `console.log('booting worker…');setTimeout(()=>{console.error('Error: Cannot find module ./config.json');console.error('    at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)');process.exit(1)},900)`
    if (step === 0) return [{ type: 'tool_use', name: 'mcp__deskcode__service_add', input: { name: '队列 Worker', command: `node -e "${js}"`, ready_delay: 3 } }]
    return [{ type: 'text', text: 'Worker 启动后很快退出了，看起来缺少 config.json。' }]
  }
  if (/后台命令|background cmd/i.test(prompt)) {
    if (step === 0) return [{ type: 'tool_use', name: 'Bash', input: { command: 'for i in $(seq 1 600); do echo "build step $i"; sleep 1; done', description: '后台监听构建', run_in_background: true } }]
    return [{ type: 'text', text: '已经在后台运行，输出可以在「服务」面板里查看。' }]
  }
  if (/查看服务|list services/i.test(prompt)) {
    if (step === 0) return [{ type: 'tool_use', name: 'mcp__deskcode__service_list', input: {} }]
    if (step === 1) return [{ type: 'tool_use', name: 'mcp__deskcode__service_logs', input: { service: 'Web 开发服务器', lines: 20 } }]
    return [{ type: 'text', text: '服务都在正常运行。' }]
  }
  if (/重启服务|restart service/i.test(prompt)) {
    if (step === 0) return [{ type: 'tool_use', name: 'mcp__deskcode__service_restart', input: { service: 'Web 开发服务器' } }]
    return [{ type: 'text', text: '已经重启。' }]
  }
  if (/重构|refactor/i.test(prompt)) {
    if (step === 0)
      return [
        { type: 'thinking', text: '用户想重构 hello.ts。先列出待办，再读取文件，然后修改并验证。' },
        { type: 'text', text: '我先整理一下步骤，然后读取 `hello.ts`。' },
        ...(process.env.FAKE_TODO ? [{ type: 'tool_use', name: 'TodoWrite', input: { todos: [
          { content: '读取 hello.ts', status: 'in_progress', activeForm: '正在读取 hello.ts' },
          { content: '修改问候语并加参数校验', status: 'pending', activeForm: '正在修改代码' },
          { content: '运行 ls 验证', status: 'pending', activeForm: '正在验证' }
        ] } }] : []),
        { type: 'tool_use', name: 'Read', input: { file_path: file } }
      ]
    if (step === 1)
      return [
        { type: 'text', text: '读取完成，现在修改问候语。' },
        { type: 'tool_use', name: 'Edit', input: { file_path: file, old_string: "return 'hello ' + name", new_string: "if (!name) throw new Error('name 不能为空')\n  return `你好，${name}！`" } }
      ]
    if (step === 2) return [{ type: 'tool_use', name: 'Bash', input: { command: 'ls -la', description: '列出目录确认文件' } }]
    return [{ type: 'text', text: md }]
  }
  if (/问我|ask/i.test(prompt)) {
    if (step === 0)
      return [
        { type: 'text', text: '在动手之前，我需要确认两个细节。' },
        { type: 'tool_use', name: 'AskUserQuestion', input: { questions: [
          { question: '你希望使用哪种测试框架？', header: '测试框架', multiSelect: false, options: [{ label: 'Vitest', description: '速度快，和 Vite 配合好' }, { label: 'Jest', description: '生态最成熟' }] },
          { question: '需要覆盖哪些场景？', header: '场景', multiSelect: true, options: [{ label: '正常输入', description: '常规参数' }, { label: '空字符串', description: '边界情况' }, { label: '超长输入', description: '压力情况' }] }
        ] } }
      ]
    return [{ type: 'text', text: '收到你的选择，我会据此编写测试。（模拟回复）' }]
  }
  if (/计划|plan/i.test(prompt)) {
    if (step === 0)
      return [
        { type: 'text', text: '我已经梳理完毕，下面是方案。' },
        { type: 'tool_use', name: 'ExitPlanMode', input: { plan: '## 方案\n\n1. 抽出 `greet` 到独立模块\n2. 增加参数校验与错误处理\n3. 补充 3 个单元测试\n4. 更新 README 示例' } }
      ]
    return [{ type: 'text', text: '计划已确认，开始执行。（模拟回复）' }]
  }
  if (/写文件|write/i.test(prompt)) {
    if (step === 0) return [{ type: 'text', text: '好的，我来创建文件。' }, { type: 'tool_use', name: 'Write', input: { file_path: `${cwd}/notes.md`, content: '# 笔记\n\n这是由 DeskCode 测试创建的文件。\n' } }]
    return [{ type: 'text', text: '文件已创建完成。' }]
  }
  // 出图：写一张 SVG 图 → 习惯性地用 open 打开（会被 DeskCode 拦截改为应用内预览）→ 回复里引用图片
  if (/出图|画图|chart/i.test(prompt)) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#fff"/><text x="24" y="40" font-size="22" fill="#19191c">访问量趋势</text>${[60, 90, 75, 130, 160, 140, 210, 240].map((v, i) => `<rect x="${50 + i * 70}" y="${330 - v}" width="40" height="${v}" rx="4" fill="#cc5f3f"/>`).join('')}</svg>`
    if (step === 0) return [{ type: 'text', text: '我先把图画出来。' }, { type: 'tool_use', name: 'Write', input: { file_path: `${cwd}/trend.svg`, content: svg } }]
    if (step === 1) return [{ type: 'tool_use', name: 'Bash', input: { command: `open ${cwd}/trend.svg`, description: '打开图片查看效果' } }]
    return [{ type: 'text', text: `图已经画好了：\n\n![访问量趋势](trend.svg)\n\n数据说明见 [README](/tmp/samples/README.md)。` }]
  }
  // 展示文件：用 DeskCode 自带的 show_file 工具展示多种格式
  if (/展示文件|show files/i.test(prompt)) {
    const S = '/tmp/samples'
    const list = ['sales-chart.png', 'logo.png', '合同示例.pdf', 'sales.xlsx', '客户名单.csv', '季度报告.docx', '发布会.pptx', 'index.html', 'README.md', 'main.py', 'demo.mp4', 'tone.mp3']
    if (step === 0) return [{ type: 'text', text: '下面把这次生成的文件都展示给你。' }, ...list.map((f) => ({ type: 'tool_use', name: 'mcp__deskcode__show_file', input: { path: `${S}/${f}` } }))]
    return [{ type: 'text', text: '以上就是全部 12 个文件，可以直接在右侧预览、另存为或分享。' }]
  }
  if (/慢|long/i.test(prompt)) {
    return [{ type: 'text', text: Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行：这是一段很长的流式输出，用来测试中途停止按钮。\n`).join('') }]
  }
  return [
    { type: 'thinking', text: '这是一个普通问题，直接回答即可。' },
    { type: 'text', text: `你好！我是模拟的 Claude（用于测试 DeskCode 客户端）。\n\n你刚才说的是：\n\n> ${prompt.slice(0, 200)}\n\n可以试试这些关键词：**重构**、**问我**、**计划**、**写文件**、**慢**。` }
  ]
}

async function streamMessage(res, blocks, model) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  const msgId = id('msg')
  send('message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
  let idx = 0
  let hasTool = false
  let outTokens = 0
  for (const b of blocks) {
    if (b.type === 'text') {
      send('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } })
      const chunks = b.text.match(/[\s\S]{1,14}/g) || []
      for (const c of chunks) {
        send('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: c } })
        outTokens += 4
        await sleep(Number(process.env.FAKE_DELAY || 18))
      }
    } else if (b.type === 'thinking') {
      send('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '', signature: '' } })
      for (const c of b.text.match(/[\s\S]{1,10}/g) || []) {
        send('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: c } })
        await sleep(12)
      }
      send('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'signature_delta', signature: 'sig' } })
    } else if (b.type === 'tool_use') {
      hasTool = true
      send('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: id('toolu'), name: b.name, input: {} } })
      const json = JSON.stringify(b.input)
      for (const c of json.match(/[\s\S]{1,24}/g) || []) {
        send('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: c } })
        await sleep(8)
      }
      outTokens += 30
    }
    send('content_block_stop', { type: 'content_block_stop', index: idx })
    idx++
  }
  send('message_delta', { type: 'message_delta', delta: { stop_reason: hasTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: outTokens + 5 } })
  send('message_stop', { type: 'message_stop' })
  res.end()
}

const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', async () => {
    const url = req.url || ''
    let body = {}
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {
      /* ignore */
    }
    if (process.env.FAKE_VERBOSE) console.log(req.method, url, (body.messages || []).length, 'msgs')
    if (url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ input_tokens: 100 }))
    }
    if (url.startsWith('/v1/messages')) {
      const model = body.model || 'claude-sonnet-4-5'
      const isMain = Array.isArray(body.tools) && body.tools.length > 3
      if (process.env.FAKE_DUMP && isMain) fs.writeFileSync('/tmp/tools.json', JSON.stringify((body.tools || []).map((t) => t.name)))
      if (isMain) fs.writeFileSync('/tmp/fake-last-main.json', JSON.stringify({ model, system: body.system, messages: body.messages }))
      if (!body.stream || !isMain) {
        // 标题 / 摘要 / 轻量调用
        const raw = lastHumanText(body.messages || [])
        const inSession = /<session>([\s\S]*?)<\/session>/.exec(raw)
        const t0 = (inSession ? inSession[1] : raw).replace(/<deskcode-attachments>[\s\S]*?<\/deskcode-attachments>/g, '').replace(/<\/?session>/g, '').replace(/\s+/g, ' ').trim().slice(0, 18) || '测试任务'
        const titleJson = JSON.stringify({ title: t0 })
        if (body.stream) return streamMessage(res, [{ type: 'text', text: titleJson }], model)
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ id: id('msg'), type: 'message', role: 'assistant', model, content: [{ type: 'text', text: titleJson }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }))
      }
      return streamMessage(res, script(body), model)
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
})
server.listen(PORT, '127.0.0.1', () => console.log(`fake anthropic listening on http://127.0.0.1:${PORT}`))
