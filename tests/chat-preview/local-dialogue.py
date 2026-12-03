#!/usr/bin/python3
"""Deterministic account-free acceptance CLI; not a model or SDK.

Must be launched as the explicit executable/argv on a real PTY, never via shell.
Every received line is data. Only an exact, separately entered 'y' while pending
creates the document; the program never evaluates or executes supplied text.
"""
import hashlib
import json
import os
from pathlib import Path
import signal
import sys
import termios
import time

cwd = Path.cwd()
audit_path = cwd / '.qa-dialogue.jsonl'
document_path = cwd / '验收说明.md'
pending = False
session = 0
if audit_path.exists():
    session = sum(1 for line in audit_path.read_text().splitlines()
                  if json.loads(line).get('kind') == 'start')
session += 1


def audit(kind, **fields):
    with audit_path.open('a', encoding='utf-8') as output:
        output.write(json.dumps({'kind': kind, 'at': time.time(), 'pid': os.getpid(),
                                 'session': session, **fields}, ensure_ascii=False) + '\n')


def emit(text):
    print(text, flush=True)


def exit_program(signum=None, frame=None):
    audit('exit', signal=signum)
    if signum is None:
        emit('LOCAL_DIALOGUE_EXIT：对话程序已退出，不进入 shell。')
    raise SystemExit(0)


for sig in [signal.SIGHUP, signal.SIGTERM]:
    signal.signal(sig, exit_program)

if not all(stream.isatty() for stream in [sys.stdin, sys.stdout, sys.stderr]):
    print('Acceptance requires a real interactive PTY', file=sys.stderr)
    raise SystemExit(92)
attrs = termios.tcgetattr(sys.stdin)
attrs[3] &= ~termios.ECHO
termios.tcsetattr(sys.stdin, termios.TCSANOW, attrs)
audit('start', tty=True, cwd=str(cwd), argv=sys.argv, ppid=os.getppid())
emit('LOCAL_DIALOGUE_READY tty=1 · 本机确定性验收程序（无模型、无账号、无 SDK）')
emit('你好。你可以让我整理文档；写入前必须在原生交互里单独输入 y 确认。')

for raw_line in sys.stdin:
    line = raw_line.rstrip('\r\n')
    audit('input', text=line, pending=pending)
    if line in ['退出', '/exit']:
        exit_program()
    if pending:
        if line == 'y':
            content = ('# DeskCode 对话预览验收\n\n'
                       '这份文档由本机确定性测试程序在真实 PTY 中生成。\n\n'
                       '## 本次结果\n\n'
                       '- 真实聊天输入与发送\n'
                       '- 显式原生交互确认后才写入\n'
                       '- 按任务工作目录隔离产出\n'
                       '- 文件卡片可手动预览\n\n'
                       f'工作目录：`{cwd.name}`\n\n'
                       'LOCAL_DOCUMENT_PROOF：没有调用第三方模型、账号或 SDK。\n')
            document_path.write_text(content, encoding='utf-8')
            audit('write', path=str(document_path), sha256=hashlib.sha256(content.encode()).hexdigest())
            pending = False
            emit('已确认并写入：验收说明.md')
            emit('文档已生成。请在右侧产出文件卡片中手动打开预览。')
        elif line.lower() in ['n', '取消']:
            pending = False
            audit('cancel')
            emit('已取消，本次没有写入任何文档。')
        else:
            emit('仍在等待显式确认；没有写入文件。仅单独输入 y 才允许写入，n 取消。')
        continue
    if '文档' in line or 'document' in line.lower():
        pending = True
        audit('approval-request')
        emit('我将整理一份验收说明.md。写入是有副作用的操作，当前尚未写入。')
        emit('NATIVE_APPROVAL_REQUIRED：请切换原生交互，单独输入 y 并按 Enter 确认，或 n 取消。')
    else:
        digest = hashlib.sha256(line.encode()).hexdigest()[:12]
        emit(f'本机对话已收到（作为文本，绝不作为 shell 命令）：{line}')
        emit(f'LOCAL_REPLY_PROOF sha256={digest} · 我可以整理文档，写入前会等待你的确认。')
audit('eof')
