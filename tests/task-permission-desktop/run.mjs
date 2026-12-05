#!/usr/bin/env node
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, realpathSync, readdirSync, existsSync, chmodSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const root = resolve(import.meta.dirname, '../..'), base = '/tmp/dc043-perm-ui';
mkdirSync(join(base, 'runs'), { recursive: true });
const run = mkdtempSync(join(base, 'runs/ui-'));
for (const dir of ['home', 'work', 'logs', 'bin', 'harness', 'app', 'app/node_modules', 'runtime-deps', 'userData/data', 'chromium', 'xdg-config', 'xdg-cache', 'xdg-data', 'xdg-runtime']) mkdirSync(join(run, dir), { recursive: true });
chmodSync(join(run, 'xdg-runtime'), 0o700);
const hashTree = dir => {
  const result = {};
  function walk(d, prefix = '') {
    if (!existsSync(d)) return;
    for (const item of readdirSync(d, { withFileTypes: true })) {
      const file = join(d, item.name), rel = join(prefix, item.name);
      if (item.isDirectory()) walk(file, rel);
      else if (item.isFile()) result[rel] = createHash('sha256').update(readFileSync(file)).digest('hex');
    }
  }
  walk(dir); return result;
};
const frozenBefore = hashTree(join(root, 'out'));
let product = process.env.DC_PERMISSION_APP;
if (!product && process.argv.includes('--build')) {
  // Development-source test build only. electron-vite's top-level outDir applies
  // separately to main/preload/renderer; never invoke npm build or shared out.
  const { build } = await import('electron-vite');
  console.log('Isolated source build:', join(run, 'app/out'));
  await build({ configFile: join(root, 'electron.vite.config.ts'), build: { outDir: join(run, 'app/out') } });
  product = join(run, 'app');
  writeFileSync(join(run, 'source-hashes.json'), JSON.stringify(hashTree(join(root, 'src')), null, 2) + '\n');
} else if (!product && existsSync(join(base, 'build.ready'))) product = readFileSync(join(base, 'build.ready'), 'utf8').trim();
if (!product) throw new Error('需要 DC_PERMISSION_APP=/path/to/ready/app 或 --build（仅构建独立 /tmp 输出，不触碰冻结 out）');
if (realpathSync(product) !== realpathSync(join(run, 'app'))) {
  // Small compiled application only; dependencies are bind-mounted, never copied.
  const { cpSync } = await import('node:fs');
  cpSync(join(product, 'out'), join(run, 'app/out'), { recursive: true });
  if (existsSync(join(product, 'resources'))) cpSync(join(product, 'resources'), join(run, 'app/resources'), { recursive: true });
}
if (!existsSync(join(run, 'app/out/main/index.js')) || !existsSync(join(run, 'app/out/preload/index.js')) || !existsSync(join(run, 'app/out/renderer/index.html'))) throw new Error('Missing compiled main/preload/renderer in isolated application');
const version = JSON.parse(readFileSync(join(root, 'package.json'))).version;
writeFileSync(join(run, 'app/package.json'), JSON.stringify({ name: 'deskcode', version, main: 'out/main/index.js' }) + '\n');
writeFileSync(join(run, 'harness/package.json'), JSON.stringify({ name: 'task-permission-desktop-harness', version, main: 'electron-probe.cjs' }) + '\n');
for (const name of ['electron-probe.cjs', 'fixture-cli.cjs']) copyFileSync(join(import.meta.dirname, name), join(run, 'harness', name));
copyFileSync(join(root, 'tests/classic-e2e/ui-driver.cjs'), join(run, 'harness/ui-driver.cjs'));
copyFileSync(join(import.meta.dirname, 'fixture-cli.cjs'), join(run, 'bin/offline-cli')); chmodSync(join(run, 'bin/offline-cli'), 0o755);
writeFileSync(join(run, 'bin/node'), '');
writeFileSync(join(run, 'userData/data/settings.json'), JSON.stringify({ claudePath: join(run, 'bin/offline-cli'), defaultPermissionMode: 'default', apiKeyEnc: '', apiBaseUrl: '', extraEnv: '', proxy: '', theme: 'light' }) + '\n');
const appBefore = hashTree(join(run, 'app'));
writeFileSync(join(run, 'build-hashes.json'), JSON.stringify(appBefore, null, 2) + '\n');
writeFileSync(join(base, 'latest.txt'), run + '\n');
const script = `set -eu
mount --make-rprivate /
mount --bind "$NODE" "$RUN/bin/node"; mount -o remount,bind,ro "$RUN/bin/node"
mount --bind "$DEPS" "$RUN/runtime-deps"; mount -o remount,bind,ro "$RUN/runtime-deps"
mount --bind "$DEPS" "$RUN/app/node_modules"; mount -o remount,bind,ro "$RUN/app/node_modules"
mount -t tmpfs -o mode=755 tmpfs /home
mount -t tmpfs -o mode=700 tmpfs /root
for d in /etc/claude-code /run/user; do if [ -d "$d" ]; then mount -t tmpfs -o mode=755 tmpfs "$d"; fi; done
ip link set lo up
cd "$RUN/work"
/usr/bin/Xvfb -displayfd 3 -screen 0 1500x1000x24 -nolisten tcp -ac 3> "$RUN/display.txt" > "$RUN/logs/xvfb.txt" 2>&1 &
xpid=$!
trap 'kill "$xpid" 2>/dev/null || true' EXIT INT TERM
for n in $(seq 1 100); do [ ! -s "$RUN/display.txt" ] || break; kill -0 "$xpid"; sleep .1; done
[ -s "$RUN/display.txt" ] || exit 1
export DISPLAY=":$(cat "$RUN/display.txt")"
export NODE_PATH="$RUN/runtime-deps" DESKCODE_USERDATA="$RUN/userData"
for DC_PHASE in main restart revoked-restart; do
 export DC_PHASE
 echo "=== real Electron $DC_PHASE ==="
 /usr/bin/timeout --kill-after=5s 170s "$RUN/runtime-deps/electron/dist/electron" --no-sandbox --disable-gpu "$RUN/harness"
done
`;
writeFileSync(join(run, 'isolate.sh'), script);
const deps = realpathSync(process.env.DC_PERMISSION_DEPS || join(root, 'node_modules'));
const env = { NODE: realpathSync(process.execPath), RUN: run, DEPS: deps, HOME: join(run, 'home'), USER: 'permission-ui', LOGNAME: 'permission-ui', PATH: join(run, 'bin') + ':/usr/bin:/bin', SHELL: '/bin/sh', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'xterm-256color', TMPDIR: run, CLAUDE_CONFIG_DIR: join(run, 'home/.claude'), XDG_CONFIG_HOME: join(run, 'xdg-config'), XDG_CACHE_HOME: join(run, 'xdg-cache'), XDG_DATA_HOME: join(run, 'xdg-data'), XDG_RUNTIME_DIR: join(run, 'xdg-runtime'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' };
writeFileSync(join(run, 'manifest.json'), JSON.stringify({ run, product, version, isolatedSourceBuild: process.argv.includes('--build'), realMain: true, realPreload: true, mockedStore: false, fixtureCli: true, realCredentials: false, network: 'unshare -Urnmpf: no external route', dependencyReuse: 'read-only bind mounts', phases: ['main', 'restart', 'revoked-restart'] }, null, 2) + '\n');
console.log('Evidence directory:', run);
const child = spawn('/usr/bin/unshare', ['-Urnmpf', '--mount-proc', '/bin/sh', join(run, 'isolate.sh')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const writeLog = data => { process.stdout.write(data); writeFileSync(join(run, 'logs/console.txt'), data, { flag: 'a' }); };
child.stdout.on('data', writeLog); child.stderr.on('data', writeLog);
const exit = await new Promise(resolveExit => child.once('exit', (code, signal) => resolveExit({ code, signal })));
const appUnchanged = JSON.stringify(appBefore) === JSON.stringify(hashTree(join(run, 'app')));
const frozenOutUnchanged = JSON.stringify(frozenBefore) === JSON.stringify(hashTree(join(root, 'out')));
const summaries = ['main', 'restart', 'revoked-restart'].map(phase => existsSync(join(run, 'logs', phase + '-summary.json')) ? JSON.parse(readFileSync(join(run, 'logs', phase + '-summary.json'))) : { phase, passed: false, error: 'not reached' });
const passed = exit.code === 0 && appUnchanged && frozenOutUnchanged && summaries.every(x => x.passed);
const report = { passed, run, exit, appUnchanged, frozenOutUnchanged, summaries };
writeFileSync(join(run, 'result.json'), JSON.stringify(report, null, 2) + '\n');
writeFileSync(join(base, 'latest-result.json'), JSON.stringify(report, null, 2) + '\n');
console.log('RESULT', JSON.stringify({ passed, run, exit, appUnchanged, frozenOutUnchanged }));
process.exitCode = passed ? 0 : 1;
