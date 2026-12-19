'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readReceipt, saveReceipt, restoreObject } = require('./owned-settings.cjs');

// agentEnv is global, but a tunnel failure belongs to one window. Track only
// windows actually using the redirect; an extension host may exit without dispose.
function claimRedirect(root) {
  const file = path.join(root, 'redirect-window-' + process.pid + '-' + randomUUID());
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  return () => { fs.rmSync(file, { force: true }); };
}
function inUse(root) {
  for (const name of fs.readdirSync(root)) {
    const match = /^redirect-window-([1-9]\d*)-[a-f0-9-]{36}$/.exec(name);
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); return true; }
    catch (error) {
      if (error.code !== 'ESRCH') return true;
      fs.rmSync(path.join(root, name), { force: true });
    }
  }
  return false;
}

const key = 'WINDSURF_API_SERVER_URL';
const keys = ['devin.acp.agentEnv', 'devin-cli', key];
const isRedirect = change => change.path.every((part, index) => part === keys[index]);
async function recoverRedirect({ context, settings, target, url }) {
  const { globalStorageUri: { fsPath: root }, extensionPath, globalState } = context;
  const env = settings.inspect('agentEnv')?.globalValue;
  if (env?.['devin-cli']?.[key] !== url) return 'unchanged';
  const receipt = readReceipt(root, extensionPath);
  let change = receipt.changes.find(isRedirect);
  if (!change) {
    const managed = globalState.get('managedEnv', {}), saved = globalState.get('savedEnv', {});
    if (managed[key] !== url || !Object.hasOwn(saved, key)) return 'unchanged';
    change = { path: keys, managed: url, original: saved[key] == null ? { exists: false } : { exists: true, value: saved[key] } };
    receipt.changes.push(change);
  }
  if (change.managed !== url || change.original.value === url) return 'unchanged';
  if (inUse(root)) return 'shared';
  saveReceipt(receipt);
  const restored = restoreObject({ [keys[0]]: env }, [change]).value[keys[0]];
  // Keep the original receipt intact on a failed write. Never run the global
  // disable path here: it also restores the model and unrelated environment.
  await settings.update('agentEnv', restored, target);
  if (inUse(root)) {
    // A second window may have claimed the still-visible old value while the
    // settings RPC was pending. Repair only our own write, never a user edit.
    const current = settings.inspect('agentEnv')?.globalValue || {};
    if (current['devin-cli']?.[key] === restored['devin-cli']?.[key]) {
      await settings.update('agentEnv', { ...current, 'devin-cli': { ...current['devin-cli'], [key]: url } }, target);
    }
    return 'shared';
  }
  const latest = readReceipt(root, extensionPath);
  latest.changes = latest.changes.filter(item => !isRedirect(item) || item.managed !== url);
  saveReceipt(latest);
  for (const state of ['managedEnv', 'savedEnv']) {
    const remaining = { ...globalState.get(state, {}) };
    if (!Object.hasOwn(remaining, key)) continue;
    delete remaining[key];
    await globalState.update(state, Object.keys(remaining).length ? remaining : undefined);
  }
  return 'restored';
}
module.exports = { claimRedirect, recoverRedirect };
