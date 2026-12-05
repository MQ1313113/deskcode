'use strict';
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), cp = require('node:child_process'), net = require('node:net');
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const { createUi } = require('./ui-driver.cjs');
const run = process.env.RUN, phase = process.env.DC_PHASE;
assert.ok(run?.startsWith('/tmp/dc043-perm-ui/runs/'));
app.setPath('userData', path.join(run, 'userData')); app.setPath('sessionData', path.join(run, 'chromium')); app.setPath('logs', path.join(run, 'logs/electron')); app.disableHardwareAcceleration();
for (const s of ['disable-background-networking', 'disable-component-update', 'disable-sync']) app.commandLine.appendSwitch(s);
const checks = [], ipc = [], created = [], save = (name, value) => fs.writeFileSync(path.join(run, 'logs', phase + '-' + name + '.json'), JSON.stringify(value, null, 2) + '\n');
let ui, done = false, step = 'startup', readOnly = false;
const log = (event, detail) => { console.log(phase, event, JSON.stringify(detail)); fs.appendFileSync(path.join(run, 'logs', phase + '-events.jsonl'), JSON.stringify({ at: new Date().toISOString(), step, event, detail }) + '\n'); };
const check = (name, detail = {}) => { checks.push(name); log('PASS ' + name, detail); };
// Observation only for tasks/permissions: delegates to the real production handler.
// Side-effect IPC outside this suite is rejected rather than launching terminals or login/install.
const originalHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => originalHandle(channel, async function(e, ...args) {
  if (['env:login', 'env:installClaude', 'env:installGit', 'env:openTerminal', 'services:start', 'services:restart'].includes(channel)) throw new Error('Outside offline UI authorization: ' + channel);
  ipc.push({ channel, args });
  try {
    const value = await listener.call(this, e, ...args);
    if (channel === 'tasks:create' && value?.ok) created.push(value.task);
    if (['tasks:create', 'tasks:setMode', 'perm:respond'].includes(channel)) log('real IPC', { channel, args, value });
    return value;
  } catch (error) { log('real IPC rejected', { channel, args, message: error.message }); throw error; }
});
for (const name of ['openExternal', 'openPath', 'showItemInFolder']) shell[name] = async () => { throw new Error('Outside offline UI authorization: shell.' + name); };
const originalError = dialog.showErrorBox.bind(dialog);
dialog.showErrorBox = (title, text) => { save('native-error', { title, text }); originalError(title, text); };
const modeButton = '.composer-left > .pop-wrap > .chip';
const confirmScope = '[role="dialog"][aria-label="完全允许（当前任务）"]';
const diskTasks = () => JSON.parse(fs.readFileSync(path.join(run, 'userData/data/tasks.json'), 'utf8'));
const modeCalls = () => ipc.filter(x => x.channel === 'tasks:setMode');
const modeText = () => ui.evaluate(sel => document.querySelector(sel)?.textContent.trim(), modeButton);
async function assertMode(text) {
  await ui.until(async () => (await modeText())?.includes(text), 'visible mode ' + text);
  if (text === '完全允许（当前任务）') {
    await ui.until(() => ui.exists('.composer-access'), 'persistent full-access risk banner');
    assert.ok(await ui.evaluate(() => document.querySelector('.composer-access')?.innerText.includes('完全允许已开启：仅当前任务')));
  } else if (text === '每次询问') assert.equal(await ui.exists('.composer-access'), false, 'Safe mode must not retain a full-access banner');
}
async function chooseMode(text) {
  await ui.until(() => ui.evaluate(() => !document.querySelector('.toast')), 'transient toast gone before next mouse click', 12000);
  await ui.click(modeButton);
  await ui.until(() => ui.exists('.composer-left .pop-item'), 'real permission menu');
  const found = await ui.evaluate(text => {
    const all = [...document.querySelectorAll('.composer-left .pop-item')];
    const node = all.find(e => e.querySelector('.pop-label')?.textContent.trim() === text);
    if (!node) throw new Error('Missing visible menu item: ' + text);
    node.setAttribute('data-permission-target', 'true');
    return all.map(e => ({ label: e.querySelector('.pop-label')?.textContent, hint: e.querySelector('.pop-hint')?.textContent, selected: e.classList.contains('sel') }));
  }, text);
  await ui.click('[data-permission-target="true"]');
  return found;
}
async function confirm() { await ui.textButton('确认，仅此任务完全允许', confirmScope); }
async function cancel() { await ui.textButton('取消，保持原权限', confirmScope); }
async function openTask(task) {
  await ui.click('[aria-label=' + JSON.stringify('任务：' + task.title) + ']');
  await ui.until(() => ui.evaluate(title => document.querySelector('.task-h')?.textContent === title, task.title), 'task switch');
  await ui.until(() => ui.evaluate(() => !document.querySelector('.loading-hist')), 'history load');
}
async function idle(id) { await ui.until(async () => (await ui.api('tasks', 'list')).find(t => t.id === id)?.state === 'idle', 'real task idle', 30000); }
async function send(text) {
  await ui.send(text);
  await ui.sleep(100);
  if (await ui.exists('.modal')) {
    const title = await ui.evaluate(() => document.querySelector('.modal-title')?.textContent || '');
    if (title.includes('信任')) await ui.textButton('信任并继续', '.modal');
  }
}
async function create(text) {
  const before = created.length; await send(text);
  await ui.until(() => created.length > before, 'real task create'); const task = created[before];
  await idle(task.id);
  await ui.until(() => ui.evaluate(text => document.querySelector('.timeline')?.textContent.includes('OFFLINE_COMPLETE ' + text), text), 'rendered fixture reply');
  return task;
}
function writable() {
  if (!readOnly) return;
  const r = cp.spawnSync('/bin/mount', ['-o', 'remount,bind,rw', path.join(run, 'userData/data')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); readOnly = false;
}
async function finish(error) {
  if (done) return; done = true; clearTimeout(watchdog);
  try { writable(); } catch (e) { error ||= e; }
  if (error) { log('FAIL', { error: error.stack }); try { await ui.screenshot('FAIL-' + phase); fs.writeFileSync(path.join(run, 'logs', phase + '-FAIL-dom.html'), await ui.evaluate(() => document.documentElement.outerHTML)); } catch {} }
  try {
    if (ui) {
      const rows = await ui.evaluate(() => window.__classicTrusted || []);
      assert.ok(rows.length > 0 && rows.every(x => x.trusted), 'All native UI actions must be trusted');
      save('trusted', rows); check('native trusted mouse/keyboard inputs', { count: rows.length, clicks: rows.filter(x => x.kind === 'click').length });
      for (const task of await ui.api('tasks', 'list')) if (['running', 'waiting'].includes(task.state)) await ui.api('tasks', 'interrupt', task.id);
    }
  } catch (e) { error ||= e; }
  save('ipc', ipc); save('summary', { passed: !error, phase, step, error: error?.stack, checks, electron: process.versions.electron, version: app.getVersion(), realMain: true, realPreload: true, mockedStore: false, officialCli: false, realCredentials: false, network: 'unshare net namespace with no external route', pid: process.pid });
  // Actual production quit path flushes disk; runner starts a new independent Electron process.
  if (error) { app.exit(1); return; }
  app.quit(); setTimeout(() => app.exit(0), 1500).unref();
}
const watchdog = setTimeout(() => finish(new Error('UI phase timeout: ' + step)), 160000);
(async () => {
  assert.equal(process.env.HOME, path.join(run, 'home')); assert.deepEqual(fs.readdirSync('/home'), []); assert.deepEqual(fs.readdirSync('/root'), []);
  assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').length, 1);
  const external = await new Promise(resolve => { const s = net.connect(443, '1.1.1.1'); s.once('error', e => resolve(e.code)); s.once('connect', () => { s.destroy(); resolve('CONNECTED'); }); s.setTimeout(1000, () => { s.destroy(); resolve('TIMEOUT'); }); });
  assert.equal(external, 'ENETUNREACH'); check('isolated HOME and no external network', { external });
  require(path.join(run, 'app/out/main/index.js')); await app.whenReady();
  const win = await new Promise((resolve, reject) => {
    const end = Date.now() + 25000;
    const poll = async () => {
      const w = BrowserWindow.getAllWindows().find(w => !w.isDestroyed());
      if (w && !w.webContents.isLoadingMainFrame() && await w.webContents.executeJavaScript('Boolean(window.api&&document.querySelector(".new-view"))').catch(() => false)) return resolve(w);
      if (Date.now() > end) return reject(new Error('Production renderer/preload failed to load')); setTimeout(poll, 75);
    }; poll();
  });
  assert.ok(win.webContents.getURL().startsWith('file:')); win.setContentSize(1450, 950); win.show(); win.focus(); win.webContents.focus();
  ui = createUi(win, run); await ui.observe(); await ui.sleep(500);
  const prefs = win.webContents.getLastWebPreferences(); assert.equal(prefs.contextIsolation, true); assert.equal(prefs.nodeIntegration, false); assert.equal(prefs.sandbox, true);
  assert.ok(fs.existsSync(path.join(run, 'app/out/preload/index.js')));
  assert.equal(await ui.evaluate(() => typeof window.require === 'undefined' && typeof window.api?.tasks?.setMode === 'function'), true);
  save('web-preferences', prefs);
  check('production window, renderer and sandboxed preload loaded', { url: win.webContents.getURL(), preloadArtifact: path.join(run, 'app/out/preload/index.js') });
  if (await ui.exists('.modal')) { const title = await ui.evaluate(() => document.querySelector('.modal-title')?.textContent || ''); if (title.includes('环境检测')) await ui.click('.modal [aria-label="关闭"]'); }
  const env = await ui.api('env', 'check'); assert.equal(env.claudePath, path.join(run, 'bin/offline-cli'));
  if (phase === 'main') {
    step = 'create two local tasks'; const a = await create('PERMISSION_UI_A'), bText = 'PERMISSION_UI_B';
    await ui.click('.new-btn'); const b = await create(bText);
    assert.notEqual(a.id, b.id); assert.notEqual(a.cwd, b.cwd); assert.equal(a.group, b.group);
    fs.writeFileSync(path.join(run, 'expected.json'), JSON.stringify({ a, b }, null, 2) + '\n'); check('two actual UI-created tasks in same project with distinct IDs and directories', { a: a.id, b: b.id });
    await openTask(a); await assertMode('每次询问');
    step = 'visible menu, cancellation, one confirmation'; const before = modeCalls().length;
    const menu = await chooseMode('完全允许（当前任务）'); save('permission-menu', menu);
    assert.ok(menu.some(x => x.label === '每次询问')); assert.ok(menu.some(x => x.label === '完全允许（当前任务）'));
    await ui.until(() => ui.exists(confirmScope + ' .modal'), 'full access confirmation');
    const warning = await ui.evaluate(scope => document.querySelector(scope).innerText, confirmScope);
    for (const text of ['PERMISSION_UI_A', '编辑、删除文件和运行命令', '不是操作系统', '其他任务', '全局默认', '重启']) assert.ok(warning.includes(text), 'visible warning: ' + text);
    assert.equal(await ui.evaluate(scope => document.querySelectorAll(scope).length, confirmScope), 1);
    assert.equal(modeCalls().length, before, 'Choosing the menu must not change permissions before confirmation');
    await ui.screenshot('01-visible-confirmation'); save('confirmation-text', warning); await cancel(); await assertMode('每次询问');
    assert.equal(modeCalls().length, before); assert.equal(diskTasks()[a.id].permissionMode, 'default'); check('visible scoped menu, single warning dialog and cancel do not grant permission');
    await chooseMode('完全允许（当前任务）'); await confirm();
    await assertMode('完全允许（当前任务）'); await ui.until(() => diskTasks()[a.id].fullAccessConfirmed === true, 'real task authorization persisted');
    assert.equal(modeCalls().length, before + 1); assert.deepEqual(modeCalls().at(-1).args, [a.id, 'bypassPermissions', true]);
    await ui.until(() => ui.evaluate(() => !document.querySelector('[role="dialog"][aria-label="完全允许（当前任务）"]')), 'one confirmation closes');
    await ui.screenshot('02-enabled-current-task'); check('exactly one confirm grants only current task through real main and persists to disk');
    step = 'switch isolation and new draft'; await openTask(b); await assertMode('每次询问'); assert.equal(diskTasks()[b.id].permissionMode, 'default'); assert.notEqual(diskTasks()[b.id].fullAccessConfirmed, true);
    await openTask(a); await assertMode('完全允许（当前任务）'); await ui.click('.new-btn'); await assertMode('每次询问');
    check('switching another task and new task draft never inherit full access');
    step = 'pending write denial and busy mode rejection'; await openTask(b); const marker = path.join(run, 'work/deny-marker'); await send('WRITE ' + marker);
    await ui.until(() => ui.exists('.ask-card.perm'), 'real Write permission card'); assert.equal(fs.existsSync(marker), false); await ui.screenshot('03-write-pending');
    await ui.textButton('拒绝', '.ask-card.perm'); await ui.textButton('确认拒绝', '.ask-card.perm'); await idle(b.id); assert.equal(fs.existsSync(marker), false);
    await ui.until(() => ui.evaluate(() => document.querySelector('.timeline')?.textContent.includes('OFFLINE_WRITE_DENY')), 'rendered denied write result'); check('real approval card denial does not write local marker');
    await send('HOLD'); await ui.until(async () => (await ui.api('tasks', 'list')).find(t => t.id === b.id)?.state === 'running', 'real held task running');
    await chooseMode('完全允许（当前任务）'); await confirm();
    await ui.until(() => ui.evaluate(() => document.querySelector('.toast')?.textContent.includes('任务正在运行')), 'visible busy rejection');
    await assertMode('每次询问'); assert.equal(diskTasks()[b.id].permissionMode, 'default'); await ui.screenshot('04-busy-rejection'); check('busy task full access attempt visibly rejected and unchanged');
    await ui.click('[aria-label="停止当前任务"]'); await idle(b.id);
    // A stopped runtime intentionally retains its interruption guard until a new turn.
    // Resume via real UI, not a store/runtime mutation, before testing a disk write.
    await send('AFTER_STOP_PERMISSION_UI_B'); await idle(b.id);
    await ui.until(() => ui.evaluate(() => !document.querySelector('.toast')), 'busy error toast naturally cleared', 12000);
    step = 'read-only disk rejection'; const data = path.join(run, 'userData/data');
    let r = cp.spawnSync('/bin/mount', ['--bind', data, data], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr);
    r = cp.spawnSync('/bin/mount', ['-o', 'remount,bind,ro', data], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); readOnly = true;
    await chooseMode('完全允许（当前任务）'); await confirm();
    await ui.until(() => ui.evaluate(() => { const s = document.querySelector('.toast')?.textContent || ''; return /EROFS|只读|read.only/i.test(s); }), 'visible read-only storage rejection');
    await assertMode('每次询问'); assert.equal(diskTasks()[b.id].permissionMode, 'default'); assert.notEqual(diskTasks()[b.id].fullAccessConfirmed, true);
    await ui.screenshot('05-storage-rejection'); writable(); check('real read-only filesystem failure is surfaced without falsely showing full access');
    await openTask(a); await assertMode('完全允许（当前任务）');
    step = 'quit for restart'; await finish(); return;
  }
  const { a, b } = JSON.parse(fs.readFileSync(path.join(run, 'expected.json'), 'utf8'));
  const tasks = await ui.api('tasks', 'list'); assert.equal(tasks.length, 2); assert.equal(created.length, 0);
  step = 'fresh process persistence'; await openTask(a);
  if (phase === 'restart') {
    await assertMode('完全允许（当前任务）'); assert.equal(diskTasks()[a.id].fullAccessConfirmed, true); await ui.screenshot('06-restart-full-access');
    await openTask(b); await assertMode('每次询问'); assert.equal(diskTasks()[b.id].permissionMode, 'default'); check('fresh Electron process displays persisted full access only for authorized task');
    step = 'manual revert'; await openTask(a); const before = modeCalls().length; await chooseMode('每次询问'); await assertMode('每次询问');
    await ui.until(() => diskTasks()[a.id].permissionMode === 'default' && diskTasks()[a.id].fullAccessConfirmed === undefined, 'revoke on real disk');
    assert.equal(modeCalls().length, before + 1); assert.equal(await ui.exists(confirmScope + ' .modal'), false); await ui.screenshot('07-manual-revert');
    await openTask(b); await assertMode('每次询问'); await openTask(a); await assertMode('每次询问'); check('manual safe-mode selection removes full-access label and persisted grant');
  } else {
    await assertMode('每次询问'); assert.equal(diskTasks()[a.id].permissionMode, 'default'); assert.equal(diskTasks()[a.id].fullAccessConfirmed, undefined);
    await openTask(b); await assertMode('每次询问'); await ui.screenshot('08-revoked-restart'); check('third independent Electron process preserves manual revocation and task isolation');
  }
  step = 'complete'; await finish();
})().catch(finish);
