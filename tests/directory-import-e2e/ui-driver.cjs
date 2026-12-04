'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
function createUi(win, run) {
  const wc = win.webContents;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function evaluate(fn, ...args) {
    const result = await wc.executeJavaScript(`(async()=>{try{return{ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return{ok:false,error:e.stack||String(e)}}})()`, true);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
  async function until(fn, label, timeout = 18000) {
    const deadline = Date.now() + timeout; let last;
    while (Date.now() < deadline) { last = await fn(); if (last) return last; await sleep(60); }
    throw new Error(`Timeout ${label}; last=${JSON.stringify(last)}`);
  }
  const byId = id => `[data-testid="${id}"]`;
  const exists = selector => evaluate(selector => { const e = document.querySelector(selector); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }, selector);
  async function click(selector, allowDisabled = false) {
    await until(() => exists(selector), 'visible ' + selector);
    if (!allowDisabled) await until(() => evaluate(selector => !document.querySelector(selector)?.disabled, selector), 'enabled ' + selector);
    const point = await evaluate(selector => {
      const e = document.querySelector(selector); e.scrollIntoView({ block: 'nearest' });
      const r = e.getBoundingClientRect(), x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(x, y); if (!hit || !e.contains(hit)) throw new Error('covered ' + selector + ' by ' + hit?.outerHTML.slice(0, 250));
      return { x, y };
    }, selector);
    wc.sendInputEvent({ type: 'mouseMove', ...point });
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
    await sleep(90);
  }
  function key(keyCode, modifiers = []) { wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers }); }
  async function select(selector, value) {
    const data = await evaluate(selector => { const e = document.querySelector(selector); return { value: e.value, values: [...e.options].map(o => o.value) }; }, selector);
    const wanted = data.values.indexOf(value);
    assert.ok(wanted >= 0, `missing option ${value}: ${JSON.stringify(data)}`);
    await click(selector); key('Home');
    for (let i = 0; i < wanted; i++) key('Down');
    key('Return');
    await until(() => evaluate((selector, value) => document.querySelector(selector)?.value === value, selector, value), 'native selection ' + value);
  }
  async function screenshot(name) {
    await evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await sleep(180);
    fs.writeFileSync(path.join(run, 'logs', name + '.png'), (await wc.capturePage()).toPNG());
  }
  async function dump(name) { fs.writeFileSync(path.join(run, 'logs', name + '.html'), await evaluate(() => document.documentElement.outerHTML)); await screenshot(name); }
  async function observe() { await evaluate(() => { window.__directoryImportTrusted = []; for (const type of ['click', 'change', 'input']) document.addEventListener(type, e => window.__directoryImportTrusted.push({ type, trusted: e.isTrusted, testid: e.target?.getAttribute?.('data-testid') }), true); }); }
  async function trusted() { const result = await evaluate(() => window.__directoryImportTrusted || []); assert.ok(result.some(e => e.type === 'click')); assert.ok(result.every(e => e.trusted), 'all UI operations must use actual Electron native input'); return result; }
  return { evaluate, until, byId, exists, click, key, select, screenshot, dump, observe, trusted, sleep };
}
module.exports = { createUi };
