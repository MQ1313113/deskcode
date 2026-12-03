#!/usr/bin/python3
"""Validate the deterministic CLI over an OS PTY before testing the product."""
import hashlib
import json
import os
from pathlib import Path
import select
import subprocess
import tempfile
import time
import unittest

PROGRAM = Path(__file__).with_name('local-dialogue.py').resolve()


class FixtureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='deskcode-chat-fixture-中文-$-')
        self.root = Path(self.tmp.name)
        self.master, slave = os.openpty()
        self.child = subprocess.Popen(['/usr/bin/python3', str(PROGRAM)], cwd=self.root,
                                      stdin=slave, stdout=slave, stderr=slave,
                                      env={'PATH': '/usr/bin:/bin', 'HOME': self.tmp.name,
                                           'LANG': 'C.UTF-8', 'TERM': 'xterm-256color'},
                                      start_new_session=True)
        os.close(slave)
        self.output = b''
        self.read_until('LOCAL_DIALOGUE_READY tty=1')

    def tearDown(self):
        if self.child.poll() is None:
            self.child.terminate()
        self.child.wait(timeout=3)
        os.close(self.master)
        self.tmp.cleanup()

    def read_until(self, text):
        expected = text.encode()
        deadline = time.monotonic() + 3
        while expected not in self.output and time.monotonic() < deadline:
            if select.select([self.master], [], [], 0.1)[0]:
                try:
                    self.output += os.read(self.master, 65536)
                except OSError:
                    break
        self.assertIn(expected, self.output)

    def line(self, text):
        os.write(self.master, (text + '\r').encode())

    def audit(self):
        return [json.loads(line) for line in (self.root / '.qa-dialogue.jsonl').read_text().splitlines()]

    def test_literal_shell_text_and_manual_confirmation(self):
        shell_text = "touch 'MUST-NOT-EXECUTE.txt'"
        self.line(shell_text)
        self.read_until('sha256=' + hashlib.sha256(shell_text.encode()).hexdigest()[:12])
        self.assertFalse((self.root / 'MUST-NOT-EXECUTE.txt').exists())
        self.line('请整理文档')
        self.read_until('NATIVE_APPROVAL_REQUIRED')
        time.sleep(0.2)
        self.assertFalse((self.root / '验收说明.md').exists())
        self.assertFalse(any(row['kind'] == 'write' for row in self.audit()))
        self.line('yes')
        self.read_until('仍在等待显式确认')
        self.assertFalse((self.root / '验收说明.md').exists())
        self.line('n')
        self.read_until('已取消，本次没有写入任何文档')
        self.line('重新整理文档')
        self.line('y')
        self.read_until('已确认并写入')
        self.assertIn('LOCAL_DOCUMENT_PROOF', (self.root / '验收说明.md').read_text())
        self.assertEqual(sum(row['kind'] == 'write' for row in self.audit()), 1)
        followup = '原生确认以后再发新的聊天文本'
        self.line(followup)
        self.read_until('sha256=' + hashlib.sha256(followup.encode()).hexdigest()[:12])
        self.assertTrue(self.audit()[0]['tty'])
        self.assertEqual(self.audit()[0]['cwd'], self.tmp.name)
        self.line('退出')
        self.read_until('LOCAL_DIALOGUE_EXIT')
        self.child.wait(timeout=3)
        self.assertEqual(self.child.returncode, 0)

    def test_reopen_never_replays_old_confirmation(self):
        self.line('请整理文档')
        self.line('y')
        self.read_until('已确认并写入')
        self.line('退出')
        self.child.wait(timeout=3)
        before = (self.root / '验收说明.md').read_bytes()
        os.close(self.master)
        self.master, slave = os.openpty()
        self.child = subprocess.Popen(['/usr/bin/python3', str(PROGRAM)], cwd=self.root,
                                      stdin=slave, stdout=slave, stderr=slave,
                                      env={'PATH': '/usr/bin:/bin', 'HOME': self.tmp.name,
                                           'LANG': 'C.UTF-8', 'TERM': 'xterm-256color'},
                                      start_new_session=True)
        os.close(slave)
        self.output = b''
        self.read_until('LOCAL_DIALOGUE_READY')
        time.sleep(0.2)
        self.assertEqual(before, (self.root / '验收说明.md').read_bytes())
        self.assertFalse(any(row['kind'] == 'input' and row['session'] == 2 for row in self.audit()))
        self.assertEqual(sum(row['kind'] == 'write' for row in self.audit()), 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
