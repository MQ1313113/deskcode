'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const net = require('node:net');
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { createUi } = require('./ui-driver.cjs');
const { installAudit } = require('./audit.cjs');
const run = process.env.RUN;
assert.ok(run?.startsWith('/tmp/deskcode-dir5-qa/run-'));
const mode = process.env.DC_DIRECTORY_PHASE;
assert.ok(['import', 'reopen'].includes(mode));
const fixture = JSON.parse(fs.readFileSync(path.join(run, 'fixture.json'), 'utf8'));
app.setPath('userData', path.join(run, 'userData'));
app.setPath('sessionData', path.join(run, 'chromium'));
app.setPath('logs', path.join(run, 'logs/electron'));
app.disableHardwareAcceleration();
for (const flag of ['disable-background-networking', 'disable-component-update', 'disable-sync']) app.commandLine.appendSwitch(flag);
const save = (name, value) => fs.writeFileSync(path.join(run, mode + '-' + name + '.json'), JSON.stringify(value, null, 2) + '\n');
const ipc = [], checks = {}, pickResponses = [];
let win, ui, phase = 'isolation', finished = false, audit;
const event = (kind, data = {}) => {
  const row = { at: Date.now(), kind, ...data };
  fs.appendFileSync(path.join(run, 'logs', mode + '-events.jsonl'), JSON.stringify(row) + '\n');
  console.log(mode, kind, JSON.stringify(data));
};
const check = name => { checks[name] = true; event('PASS', { name }); };
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => handle(channel, async function (e, ...args) {
  const record = { channel, args }; ipc.push(record); event('ipc', { channel, args });
  try { const result = await listener.call(this, e, ...args); record.result = result; return result; }
  catch (error) { record.error = error.message; throw error; }
});
// The sole product behavior substitution: the native picker selects a controlled fixture or cancel.
dialog.showOpenDialog = async (...args) => {
  const options = args.find(value => value && Array.isArray(value.properties));
  assert.ok(options?.properties.includes('openDirectory'), 'only the native directory picker may be replaced');
  assert.ok(pickResponses.length, 'unexpected native picker');
  const selected = pickResponses.shift();
  event('native-directory-picker', { selected, properties: options.properties });
  return { canceled: selected === null, filePaths: selected === null ? [] : [selected] };
};
const watchdog = setTimeout(() => finish(new Error('170 second global test timeout')), 170000);
async function finish(error) {
  if (finished) return; finished = true; clearTimeout(watchdog);
  if (error) {
    event('FAIL', { phase, error: error.stack });
    try { await ui?.dump(mode + '-FAIL-' + phase); } catch (captureError) { event('capture-failed', { error: captureError.message }); }
  }
  save('ipc-audit', ipc);
  save('fs-process-audit', audit || {});
  save('summary', { passed: !error, phase, error: error?.stack, mode, checks, electron: process.versions.electron, chrome: process.versions.chrome, version: app.getVersion(), scope: 'Real built Electron main + sandboxed renderer + context-isolated preload + product IPC + real disk store. Only native directory picker replaced. No real user directory/login/conversation/provider calls.', limitations: ['Read audit is main-process Node fs API observation, not a kernel syscall trace.', 'All legacy chat samples are synthetic; harness hashes fixture bytes before/after outside product.'] });
  app.exit(error ? 1 : 0);
}
const disk = () => JSON.parse(fs.readFileSync(path.join(run, 'userData/workbench-v1.json'), 'utf8'));
const state = () => ui.evaluate(() => window.desk.list());
const row = file => `[data-testid="import-row"][data-path=${JSON.stringify(file)}]`;
const rowField = (file, id) => row(file) + ` [data-testid="${id}"]`;
const ipcCount = channel => ipc.filter(record => record.channel === channel).length;
const latestPreview = () => [...ipc].reverse().find(record => record.channel === 'desk:pickDirectoryImport' && record.result)?.result;
async function openImport() {
  await ui.click('[data-testid="import-open"][data-source="sidebar"]');
  await ui.until(() => ui.exists(ui.byId('import-dialog')), 'actual import dialog');
}
async function scan() {
  pickResponses.push(fixture.root);
  await ui.click(ui.byId('import-picker'));
  await ui.until(() => latestPreview()?.root === fixture.root && ui.exists(row(fixture.package)), 'real main process scan and rendered rows');
  return latestPreview();
}
async function setPicks() {
  for (const file of [fixture.ordinaryTask, fixture.ordinaryProject]) {
    assert.equal(await ui.evaluate(selector => document.querySelector(selector)?.value, rowField(file, 'import-kind')), '', 'ordinary folders require explicit kind');
    assert.equal(await ui.evaluate(selector => document.querySelector(selector)?.disabled, rowField(file, 'import-check')), true, 'ordinary folder checkbox disabled until kind chosen');
  }
  await ui.select(rowField(fixture.ordinaryTask, 'import-kind'), 'task');
  await ui.select(rowField(fixture.ordinaryProject, 'import-kind'), 'project');
  for (const file of [fixture.ordinaryTask, fixture.ordinaryProject]) assert.equal(await ui.evaluate(selector => document.querySelector(selector)?.checked, rowField(file, 'import-check')), false, 'changing type never selects automatically');
  for (const file of [fixture.package, fixture.task, fixture.ordinaryTask, fixture.ordinaryProject]) await ui.click(rowField(file, 'import-check'));
  assert.equal(await ui.evaluate(selector => document.querySelector(selector)?.checked, rowField(fixture.git, 'import-check')), false, 'parent project is not silently selected');
  assert.equal(await ui.evaluate(() => document.querySelector('[data-testid="import-confirm"]')?.disabled), false);
  const parentText = await ui.evaluate(selector => document.querySelector(selector)?.textContent, rowField(fixture.ordinaryTask, 'import-parent'));
  assert.ok(parentText?.includes(fixture.git), 'task preview explicitly shows its actual project parent');
  save('selected-preview-dom', await ui.evaluate(() => ({ rows: [...document.querySelectorAll('[data-testid="import-row"]')].map(e => ({ path: e.getAttribute('data-path'), suggested: e.getAttribute('data-suggested'), kind: e.querySelector('[data-testid="import-kind"]')?.value, checked: e.querySelector('[data-testid="import-check"]')?.checked, parent: e.querySelector('[data-testid="import-parent"]')?.textContent })), selection: document.querySelector('[data-testid="import-selection"]')?.textContent })));
}
async function verifyImported(label) {
  const list = await state();
  assert.equal(list.projects.length, 3, 'only selected/required projects imported');
  assert.equal(list.tasks.length, 2, 'only selected task folders imported');
  assert.deepEqual(list.projects.map(p => p.path).sort(), [fixture.git, fixture.package, fixture.ordinaryProject].sort());
  assert.deepEqual(list.tasks.map(t => t.cwd).sort(), [fixture.task, fixture.ordinaryTask].sort());
  const parent = list.projects.find(p => p.path === fixture.git);
  for (const task of list.tasks) {
    assert.equal(task.projectId, parent.id, 'actual task parent agrees with import preview');
    assert.ok(fs.statSync(task.cwd).isDirectory(), 'cwd is the existing real fixture directory');
    const selector = `[data-testid="sidebar"] [data-project-id="${parent.id}"] [data-task-id="${task.id}"] [data-testid="task-select"]`;
    await ui.until(() => ui.exists(selector), 'actual sidebar task under correct project');
    assert.equal(await ui.evaluate(selector => document.querySelector(selector)?.title, selector), task.cwd);
  }
  for (const project of list.projects) {
    assert.ok(fs.statSync(project.path).isDirectory());
    const selector = `[data-testid="sidebar"] [data-project-id="${project.id}"] [data-testid="project-select"]`;
    await ui.until(() => ui.exists(selector), 'actual sidebar project');
    assert.equal(await ui.evaluate(selector => document.querySelector(selector)?.title, selector), project.path);
  }
  const saved = disk();
  assert.deepEqual(saved.projects, list.projects, 'renderer API and on-disk project metadata agree');
  assert.deepEqual(saved.tasks.map(({ terminalState, ...task }) => task), list.tasks, 'renderer API and on-disk task metadata agree');
  assert.ok(saved.tasks.every(task => task.terminalState === 'stopped'), 'imported tasks never auto-start terminal');
  save(label + '-list', list); save(label + '-disk', saved);
  return list;
}
(async () => {
  assert.equal(process.env.HOME, path.join(run, 'home'));
  assert.deepEqual(fs.readdirSync('/home'), [], 'real user home trees hidden');
  assert.deepEqual(fs.readdirSync('/root'), [], 'root user tree hidden');
  assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').length, 1, 'isolated network has no route');
  if (mode === 'import') { assert.deepEqual(fs.readdirSync(path.join(run, 'home')), []); assert.deepEqual(fs.readdirSync(path.join(run, 'userData')), []); }
  const external = await new Promise(resolve => {
    const socket = net.connect(443, '1.1.1.1');
    socket.once('error', error => resolve(error.code));
    socket.once('connect', () => { socket.destroy(); resolve('CONNECTED'); });
    socket.setTimeout(1000, () => { socket.destroy(); resolve('TIMEOUT'); });
  });
  assert.equal(external, 'ENETUNREACH');
  save('isolation', { HOME: process.env.HOME, userData: app.getPath('userData'), realHomeHidden: true, externalNetwork: external, credentialsInherited: false });
  check('freshIndependentProfileAndRealHomeHiddenAndNoExternalNetwork');
  audit = installAudit(run, mode);
  phase = 'product-start';
  require(path.join(run, 'app/out/main/index.js'));
  await app.whenReady();
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    win = BrowserWindow.getAllWindows().find(window => !window.isDestroyed());
    if (win && !win.webContents.isLoadingMainFrame() && await win.webContents.executeJavaScript('Boolean(window.desk?.pickDirectoryImport && document.querySelector("[data-testid=home-view]"))')) break;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  assert.ok(win && Date.now() < deadline, 'final built renderer and real preload must load');
  assert.ok(win.webContents.getURL().startsWith('file:'));
  const preferences = win.webContents.getLastWebPreferences();
  assert.equal(preferences.contextIsolation, true); assert.equal(preferences.sandbox, true); assert.equal(preferences.nodeIntegration, false);
  save('web-preferences', preferences);
  const preload = preferences.preload || preferences.preloadURL;
  if (preload) assert.ok(String(preload).includes(path.join(run, 'app/out/preload')), 'preload points to unmodified product snapshot');
  assert.equal(await win.webContents.executeJavaScript('typeof window.desk.pickDirectoryImport'), 'function', 'real sandbox preload exposed import bridge');
  assert.equal(app.getPath('userData'), path.join(run, 'userData'));
  win.setContentSize(1450, 950); win.show(); win.focus(); win.webContents.focus();
  ui = createUi(win, run); await ui.observe();
  check('actualFinalRendererPreloadAndMainWithProductSecurityBoundary');
  if (mode === 'reopen') {
    phase = 'reopen';
    await ui.click(ui.byId('home'));
    const list = await verifyImported('reopened');
    assert.deepEqual(list, JSON.parse(fs.readFileSync(path.join(run, 'import-confirmed-list.json'), 'utf8')), 'new Electron process preserves same IDs, paths and ownership');
    await ui.dump('08-reopened-persistent-sidebar');
    check('separateElectronProcessReopensPersistedSidebarAndDiskWithSameIds');
  } else {
    phase = 'initial';
    const initial = await state(); assert.deepEqual(initial.projects, []); assert.deepEqual(initial.tasks, []);
    const initialDisk = fs.readFileSync(path.join(run, 'userData/workbench-v1.json'), 'utf8');
    await openImport();
    assert.equal(await ui.evaluate(() => document.querySelector('[data-testid="import-confirm"]')?.disabled), true);
    await ui.click(ui.byId('import-confirm'), true);
    assert.equal(ipcCount('desk:confirmDirectoryImport'), 0, 'disabled confirm never invokes real main IPC');
    await ui.dump('01-empty-no-selection');
    check('noSelectionCannotConfirm');
    phase = 'native-cancel';
    pickResponses.push(null); await ui.click(ui.byId('import-picker'));
    await ui.until(() => ipc.some(record => record.channel === 'desk:pickDirectoryImport' && record.result === null), 'native picker cancel returned through actual preload');
    assert.deepEqual((await state()).projects, []);
    assert.equal(await ui.evaluate(() => document.querySelector('[data-testid="import-confirm"]')?.disabled), true);
    check('nativePickerCancelCreatesNothing');
    phase = 'preview-cancel';
    const preview = await scan();
    save('preview', preview);
    assert.equal(preview.truncated, false, 'small controlled tree is fully within declared scan bounds');
    assert.equal(preview.rows.find(r => r.path === fixture.git)?.suggested, 'project');
    assert.equal(preview.rows.find(r => r.path === fixture.package)?.suggested, 'project');
    assert.equal(preview.rows.find(r => r.path === fixture.task)?.suggested, 'task');
    assert.equal(preview.rows.find(r => r.path === fixture.task)?.parentProjectPath, fixture.git);
    assert.equal(preview.rows.find(r => r.path === fixture.unmarkedProject)?.suggested, 'project', 'plain parent with a direct DeskCode UUID task is recognized without manifest');
    assert.equal(preview.rows.find(r => r.path === fixture.unmarkedTask)?.suggested, 'task');
    assert.equal(preview.rows.find(r => r.path === fixture.unmarkedTask)?.parentProjectPath, fixture.unmarkedProject);
    assert.equal(preview.rows.find(r => r.path === fixture.ordinaryTask)?.suggested, 'folder');
    assert.equal(preview.rows.find(r => r.path === fixture.ordinaryProject)?.suggested, 'folder');
    const excluded = preview.rows.filter(r => r.path.split(path.sep).some(s => ['.claude', 'node_modules', 'vendor', 'external-link'].includes(s)) || r.path.startsWith(fixture.external));
    assert.deepEqual(excluded, [], 'legacy chats, dependency dirs and external symlink targets are not candidates');
    assert.equal(await ui.evaluate(() => [...document.querySelectorAll('[data-testid="import-check"]')].some(e => e.checked)), false, 'scan never automatically selects');
    assert.equal(await ui.evaluate(() => document.querySelector('[data-testid="import-confirm"]')?.disabled), true);
    await setPicks(); await ui.dump('02-selected-preview-before-cancel');
    await ui.click(ui.byId('import-cancel'));
    await ui.until(async () => !await ui.exists(ui.byId('import-dialog')), 'preview cancel closes');
    assert.equal(ipcCount('desk:confirmDirectoryImport'), 0);
    assert.ok(ipc.some(record => record.channel === 'desk:cancelDirectoryImport' && record.args[0] === preview.token));
    assert.deepEqual((await state()).projects, []); assert.deepEqual((await state()).tasks, []);
    assert.equal(fs.readFileSync(path.join(run, 'userData/workbench-v1.json'), 'utf8'), initialDisk, 'preview and cancel never mutate persistent index');
    check('previewAndCancelNeverWriteProjectTaskMetadata');
    check('typePreviewRecognizesMarkersTasksAndRequiresExplicitOrdinaryFolderKinds');
    check('scanSkipsOldChatsDependenciesAndExternalSymlinks');
    phase = 'real-ui-confirm';
    await openImport(); await scan(); await setPicks(); await ui.dump('03-ready-real-confirm');
    await ui.click(ui.byId('import-confirm'));
    await ui.until(() => ipc.some(record => record.channel === 'desk:confirmDirectoryImport' && record.result?.projectsAdded === 3 && record.result?.tasksAdded === 2), 'real confirmation persisted expected projects and tasks');
    await ui.until(() => ui.exists(ui.byId('import-result')), 'real visible success result');
    await ui.dump('04-real-confirm-success');
    assert.equal(ipcCount('desk:confirmDirectoryImport'), 1, 'exactly one IPC from explicit UI confirmation');
    const confirmed = await verifyImported('confirmed');
    assert.equal(await ui.exists(ui.byId('home-view')), true, 'import does not automatically switch to a task or start a conversation');
    check('realUiConfirmationSidebarDiskAndTaskOwnershipAgree');
    check('implicitParentProjectMatchesExplicitTaskPreview');
    await ui.click(ui.byId('import-cancel'));
    await ui.until(async () => !await ui.exists(ui.byId('import-dialog')), 'successful import dialog closed');
    phase = 'duplicate';
    await openImport(); const duplicate = await scan();
    for (const [file, kind] of [[fixture.git, 'project'], [fixture.package, 'project'], [fixture.ordinaryProject, 'project'], [fixture.task, 'task'], [fixture.ordinaryTask, 'task']]) {
      assert.ok(duplicate.rows.find(r => r.path === file)?.existing.includes(kind), 'duplicate scan marks existing actual kind');
      assert.equal(await ui.evaluate(selector => document.querySelector(selector)?.checked, rowField(file, 'import-check')), false, 'duplicates are not silently selected');
    }
    assert.equal(await ui.evaluate(() => document.querySelector('[data-testid="import-confirm"]')?.disabled), true);
    await ui.click(ui.byId('import-confirm'), true);
    assert.equal(ipcCount('desk:confirmDirectoryImport'), 1, 'duplicate-only UI cannot submit');
    await ui.dump('05-duplicate-import-ui');
    // Supplemental real preload/main IPC call tests backend idempotency even if a stale/malicious UI replays existing rows.
    const picks = [[fixture.package, 'project'], [fixture.ordinaryProject, 'project'], [fixture.task, 'task'], [fixture.ordinaryTask, 'task']].map(([file, kind]) => ({ id: duplicate.rows.find(r => r.path === file).id, kind }));
    const result = await ui.evaluate((token, picks) => window.desk.confirmDirectoryImport(token, picks), duplicate.token, picks);
    assert.equal(result.projectsAdded, 0); assert.equal(result.tasksAdded, 0);
    save('duplicate-result', result);
    assert.deepEqual(await verifyImported('duplicate'), confirmed, 'repeated real main confirmation adds no records');
    check('duplicateUiBlockedAndRealBackendConfirmationIdempotent');
    await ui.click(ui.byId('import-cancel'));
    await ui.until(async () => !await ui.exists(ui.byId('import-dialog')), 'duplicate dialog closed');
    await ui.dump('06-final-sidebar');
  }
  phase = 'final-audit';
  await ui.sleep(500);
  assert.equal(fs.existsSync(path.join(run, 'home/DeskCode 工作区')), false, 'no automatic default workspace creation');
  assert.deepEqual(fs.readdirSync(path.join(run, 'home')), [], 'HOME remains empty: no hidden config or workspace writes');
  const forbidden = ipc.filter(record => /^(desk:(?:newTask|open|input|restart)|desk:chat:(?:quick-task|submit|start|send|login|configure)|workbench:extras:(?:addService|startService))$/.test(record.channel));
  assert.deepEqual(forbidden, [], 'no auto-created tasks, CLI conversations/login, shell or service start IPC');
  const versionProbes = audit.processes.filter(record => record.method === 'spawn' && record.args?.length && record.args.at(-1) === '--version');
  const nonVersionProcesses = audit.processes.filter(record => !versionProbes.includes(record));
  assert.deepEqual(nonVersionProcesses, [], 'no conversation/login/shell/service child process; pre-existing homepage --version discovery is explicitly not classified as a conversation');
  save('process-scope', { homepageVersionProbes: versionProbes, nonVersionProcesses, note: 'The app may independently detect installed CLI versions on homepage. This import test does not claim the whole application never probes versions.' });
  assert.deepEqual(audit.legacy, [], 'product main-process fs APIs never opened/read synthetic .claude content');
  save('trusted-input', await ui.trusted());
  check('noCliConversationLoginShellOrServiceProcessExcludingHomepageVersionDiscovery');
  check('noAutomaticWorkingDirectoryOrHomeConfigCreation');
  check('observedMainProcessFsNeverOpenedOrReadSyntheticOldChatContent');
  phase = 'complete'; await finish();
})().catch(finish);
