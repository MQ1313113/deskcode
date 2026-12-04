'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const cp = require('node:child_process');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
function installAudit(run, phase) {
  const legacy = [], processes = [], fileAccess = [];
  const rawAppend = fs.appendFileSync.bind(fs);
  const normalize = value => {
    try { if (value instanceof URL) return fileURLToPath(value); if (Buffer.isBuffer(value)) return value.toString(); return typeof value === 'string' ? path.resolve(value) : null; } catch { return null; }
  };
  const log = (type, row) => rawAppend(path.join(run, 'logs', phase + '-audit.jsonl'), JSON.stringify({ at: Date.now(), type, ...row }) + '\n');
  function observe(method, value) {
    const file = normalize(value);
    if (!file || !file.startsWith(path.join(run, 'fixtures') + path.sep)) return;
    const row = { method, path: file }; fileAccess.push(row); log('fixture-file-access', row);
    if (file.split(path.sep).includes('.claude') && !['readdir', 'readdirSync', 'promises.readdir', 'opendir', 'opendirSync', 'promises.opendir'].includes(method)) { legacy.push(row); log('legacy-content-open-or-read', row); }
  }
  // Transparent observation only: exact original arguments/results, no fake reads or failures.
  for (const name of ['readFile', 'readFileSync', 'open', 'openSync', 'createReadStream', 'readdir', 'readdirSync', 'opendir', 'opendirSync']) {
    const original = fs[name];
    fs[name] = function (...args) { observe(name, args[0]); return original.apply(this, args); };
  }
  for (const name of ['readFile', 'open', 'readdir', 'opendir']) {
    const original = fsp[name];
    fsp[name] = function (...args) { observe('promises.' + name, args[0]); return original.apply(this, args); };
  }
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = cp[name];
    cp[name] = function (...args) {
      const row = { method: name, executable: String(args[0]), args: Array.isArray(args[1]) ? args[1].map(String) : undefined };
      processes.push(row); log('child-process', row); return original.apply(this, args);
    };
  }
  require('node:module').syncBuiltinESMExports();
  return { legacy, processes, fileAccess, scope: 'Main-process Node fs readFile/open/createReadStream and fs/promises readFile/open, before real product require. No behavioral replacement. Synthetic .claude fixture only; not a kernel-wide syscall claim.' };
}
module.exports = { installAudit };
