'use strict'
// TEST FIXTURE ONLY, never configured by the application. No model/network/shell.
if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(90)
process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
let text = ''
process.stdout.write('\x1b[?2004h工具已就绪（真实 TTY 测试夹具）\r\n')
process.stdin.on('data', (data) => {
  text += data
  let at
  while ((at = text.indexOf('\r')) !== -1) {
    const raw = text.slice(0, at).replace(/\x1b\[20[01]~/g, '')
    text = text.slice(at + 1)
    if (raw === 'EXIT') { process.stdout.write('\x1b[?2004l'); process.exit(0) }
    process.stdout.write('\r\n程序结果：' + [...raw].reverse().join('') + '\r\n')
  }
})
