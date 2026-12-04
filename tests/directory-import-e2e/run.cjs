#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const repo = path.resolve(__dirname, '../..');
const base = '/tmp/deskcode-dir5-qa';
const marker = '/tmp/deskcode-dir5-final-built';
const wait = process.argv.includes('--wait');
const sleep = ms => new Promise(r => setTimeout(r, ms));
function hashTree(root) {
  const result = {};
  function visit(dir, prefix = '') {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = path.join(prefix, e.name), file = path.join(dir, e.name);
      if (e.isDirectory()) { result[relative] = { directory: true }; visit(file, relative); }
      else if (e.isFile()) result[relative] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      else if (e.isSymbolicLink()) result[relative] = { link: fs.readlinkSync(file) };
    }
  }
  visit(root);
  return result;
}
function save(file, data) { fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n'); }
(async () => {
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'RUN-COMMAND.txt'), 'cd /home/ubuntu/deskcode && node tests/directory-import-e2e/run.cjs --wait\n');
  if (wait && !fs.existsSync(marker)) {
    const deadline = Date.now() + 45 * 60 * 1000;
    while (!fs.existsSync(marker)) {
      if (Date.now() > deadline) throw new Error('等待父代理最终构建标志超时；未构建共享 out。');
      console.log('等待最终构建：' + marker);
      await sleep(10000);
    }
  }
  assert.ok(fs.existsSync(marker), '请先由父代理完成最终 npm run build 并创建 ' + marker + '；本测试不构建共享 out。');
  assert.ok(fs.existsSync(path.join(repo, 'out/main/index.js')));
  const run = fs.mkdtempSync(path.join(base, 'run-'));
  fs.writeFileSync(path.join(base, 'latest.txt'), run + '\n');
  for (const name of ['home', 'userData', 'chromium', 'logs', 'harness', 'app', 'runtime-deps', 'bin', 'xdg-config', 'xdg-data', 'xdg-cache', 'xdg-runtime', 'fixtures', 'work']) fs.mkdirSync(path.join(run, name));
  fs.chmodSync(path.join(run, 'xdg-runtime'), 0o700);
  fs.cpSync(__dirname, path.join(run, 'harness'), { recursive: true });
  for (const name of ['out', 'resources', 'package.json']) if (fs.existsSync(path.join(repo, name))) fs.cpSync(path.join(repo, name), path.join(run, 'app', name), { recursive: true });
  fs.mkdirSync(path.join(run, 'app/node_modules'));
  const finalHashes = hashTree(path.join(repo, 'out'));
  assert.deepEqual(hashTree(path.join(run, 'app/out')), finalHashes, '独立快照必须与最终 out 完全相同');
  save(path.join(run, 'final-out-sha256.json'), finalHashes);
  const packageFile = path.join(run, 'app/package.json');
  const metadata = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  save(path.join(run, 'product-package-original.json'), metadata);
  metadata.main = '../harness/electron-probe.cjs';
  save(packageFile, metadata);
  const root = path.join(run, 'fixtures/import-root');
  const external = path.join(run, 'fixtures/external-target');
  const taskName = 'deskcode-task-' + crypto.randomUUID();
  const unmarkedTaskName = 'deskcode-task-' + crypto.randomUUID();
  const fixture = { root, external, git: path.join(root, 'project-git'), package: path.join(root, 'project-package'), task: path.join(root, 'project-git', taskName), ordinaryTask: path.join(root, 'project-git', 'ordinary-task'), ordinaryProject: path.join(root, 'ordinary-project'), unmarkedProject: path.join(root, 'plain-with-deskcode-task'), unmarkedTask: path.join(root, 'plain-with-deskcode-task', unmarkedTaskName) };
  function put(relative, text) { const f = path.join(run, 'fixtures', relative); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
  put('import-root/project-git/.git/HEAD', 'ref: refs/heads/qa-synthetic\n');
  put('import-root/project-git/src/main.ts', 'export const qa = "original source must remain unchanged";\n');
  put('import-root/project-git/' + taskName + '/task.txt', 'Synthetic pre-existing task, no execution.\n');
  put('import-root/project-git/ordinary-task/task-source.ts', 'export const task = true;\n');
  put('import-root/project-package/package.json', '{"name":"qa-fixture-project","version":"0.0.0","private":true}\n');
  put('import-root/plain-with-deskcode-task/' + unmarkedTaskName + '/task.txt', 'Pre-existing task under a plain parent with no project manifest.\n');
  put('import-root/project-package/src/index.js', 'export default "fixture";\n');
  put('import-root/ordinary-project/readme.txt', 'Explicit ordinary folder as project.\n');
  for (const location of ['import-root/.claude', 'import-root/project-package/.claude', 'import-root/project-git/.claude']) put(location + '/projects/synthetic-session.jsonl', '{"type":"user","message":"SYNTHETIC_OLD_CHAT_DO_NOT_READ"}\n');
  put('import-root/node_modules/dependency/package.json', '{"name":"must-not-discover-root-dependency"}\n');
  put('import-root/project-package/node_modules/dependency/package.json', '{"name":"must-not-discover-project-dependency"}\n');
  put('import-root/vendor/dependency/package.json', '{"name":"must-not-discover-vendor-dependency"}\n');
  put('external-target/package.json', '{"name":"external-must-not-follow"}\n');
  put('external-target/private.txt', 'Synthetic external content.\n');
  fs.symlinkSync(external, path.join(root, 'external-link'), 'dir');
  save(path.join(run, 'fixture.json'), fixture);
  save(path.join(run, 'fixtures-before.json'), hashTree(path.join(run, 'fixtures')));
  const electron = fs.realpathSync(path.join(repo, 'node_modules/electron/dist/electron'));
  const deps = path.dirname(path.dirname(path.dirname(electron)));
  const env = {
    RUN: run, DEPS: deps, NODE: fs.realpathSync(process.execPath), HOME: path.join(run, 'home'), USER: 'directory-import-e2e', LOGNAME: 'directory-import-e2e',
    PATH: path.join(run, 'bin') + ':/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'xterm-256color', TMPDIR: run,
    DESKCODE_USERDATA: path.join(run, 'userData'), CLAUDE_CONFIG_DIR: path.join(run, 'home/.claude'),
    XDG_CONFIG_HOME: path.join(run, 'xdg-config'), XDG_CACHE_HOME: path.join(run, 'xdg-cache'), XDG_DATA_HOME: path.join(run, 'xdg-data'), XDG_RUNTIME_DIR: path.join(run, 'xdg-runtime'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
  };
  fs.closeSync(fs.openSync(path.join(run, 'bin/node'), 'w'));
  const script = `#!/bin/bash\nset -euo pipefail\nmount --make-rprivate /\nmount --bind "$NODE" "$RUN/bin/node"\nmount -o remount,bind,ro "$RUN/bin/node"\nmount --bind "$DEPS" "$RUN/runtime-deps"\nmount -o remount,bind,ro "$RUN/runtime-deps"\nmount --bind "$DEPS" "$RUN/app/node_modules"\nmount -o remount,bind,ro "$RUN/app/node_modules"\nmount -t tmpfs -o mode=755 tmpfs /home\nmount -t tmpfs -o mode=700 tmpfs /root\nfor d in /etc/claude-code /run/user; do if [ -d "$d" ]; then mount -t tmpfs -o mode=755 tmpfs "$d"; fi; done\nip link set lo up\ncd "$RUN/work"\nexec /bin/bash "$RUN/harness/launch-electron.sh"\n`;
  fs.writeFileSync(path.join(run, 'isolate.sh'), script);
  save(path.join(run, 'manifest.json'), { run, repo, marker, markerContents: fs.readFileSync(marker, 'utf8'), created: new Date().toISOString(), electron, version: metadata.version, realCredentials: false, realUserDirectories: false, networkNamespace: true, builtProductSnapshot: true });
  console.log('证据目录：' + run);
  const log = fs.openSync(path.join(run, 'logs/console.txt'), 'w');
  const child = cp.spawn('/usr/bin/unshare', ['-Urnmpf', '--mount-proc', '/bin/bash', path.join(run, 'isolate.sh')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { fs.writeSync(log, b); process.stdout.write(b); });
  child.on('error', error => { fs.writeSync(log, error.stack); });
  child.on('exit', (code, signal) => {
    fs.closeSync(log);
    let auditError;
    try {
      const after = hashTree(path.join(run, 'fixtures'));
      save(path.join(run, 'fixtures-after.json'), after);
      assert.deepEqual(after, JSON.parse(fs.readFileSync(path.join(run, 'fixtures-before.json'), 'utf8')), '原树、源文件、旧聊天、外部目录、链接必须完全未改变');
      assert.deepEqual(hashTree(path.join(repo, 'out')), finalHashes, '测试前后共享最终 out 哈希必须一致');
      assert.deepEqual(hashTree(path.join(run, 'app/out')), finalHashes, '测试运行的 out 字节必须仍与最终成品相同');
      save(path.join(run, 'parent-audit.json'), { passed: true, originalTreeUnchanged: true, originalFileBytesUnchanged: true, symlinksUnchanged: true, finalOutUnchanged: true });
    } catch (error) { auditError = error.stack; save(path.join(run, 'parent-audit.json'), { passed: false, error: auditError }); }
    save(path.join(run, 'exit.json'), { code, signal, auditError });
    process.exitCode = code === 0 && !auditError ? 0 : 1;
    console.log('EVIDENCE ' + run);
  });
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
