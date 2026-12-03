import assert from 'node:assert/strict'
import { OutputGate } from '../src/outputGate.ts'

let output = ''
const gate = new OutputGate(data => { output += data })
const event = (seq, data) => ({ id: 'task-1', seq, data })
gate.receive(event(3, '旧'))
gate.receive(event(5, '文'))
gate.receive(event(4, '中'))
gate.receive(event(5, '文'))
gate.snapshot({ buffer: '快照', running: true, seq: 3 })
assert.equal(output, '快照中文')
gate.receive(event(5, '重复'))
gate.receive(event(2, '重复'))
gate.receive(event(6, '<script>literal</script>'))
assert.equal(output, '快照中文<script>literal</script>')
gate.begin(); output = ''
gate.receive(event(7, '旧终端尾部'))
gate.receive(event(9, '新输出'))
gate.snapshot({ buffer: '新终端', running: true, seq: 8 })
assert.equal(output, '新终端新输出')
gate.receive(event(8, '重复'))
assert.equal(output, '新终端新输出')
gate.begin(); gate.receive(event(10, '输出')); gate.fail()
assert.equal(output, '新终端新输出')
gate.snapshot({ buffer: '恢复快照', running: false, seq: 10 })
assert.equal(output, '新终端新输出恢复快照')
console.log('PASS output-gate: snapshot race, replay ordering, duplicate filtering, restart sequence, failed open')
