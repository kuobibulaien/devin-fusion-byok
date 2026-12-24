'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { relaunch } = require('../src/runtime/relaunch-helper.cjs');

const exe = path.resolve('Dev in', 'Devin.exe');
function fixture() {
  const calls = [];
  const sleep = async ms => calls.push(['sleep', ms]);
  const spawn = (...args) => { calls.push(['spawn', ...args]); return { pid: 456, unref() { calls.push(['unref']); } }; };
  return { calls, options: { pid: 123, exe, spawn, sleep, isAlive: () => false } };
}

test('a dead main process relaunches the app with a clean environment', async () => {
  const { calls, options } = fixture();
  const env = { ELECTRON_RUN_AS_NODE: '1', VSCODE_PID: '123', Electron_Debug: '1', vscode_ipc_hook: 'old', PATH: 'keep' };
  assert.equal(await relaunch({ ...options, env }), true);
  assert.deepEqual(calls, [['sleep', 1000], ['spawn', exe, [], {
    detached: true, stdio: 'ignore', cwd: path.dirname(exe), env: { PATH: 'keep' },
  }], ['unref']]);
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

test('a cancelled quit times out without relaunching', async () => {
  const { calls, options } = fixture();
  assert.equal(await relaunch({ ...options, isAlive: () => true, waitSeconds: 1 }), false);
  assert.deepEqual(calls, [['sleep', 500], ['sleep', 500]]);
});

test('the helper treats EPERM as alive and ESRCH as exited', async t => {
  const { calls, options } = fixture();
  const errors = ['EPERM', 'ESRCH'];
  t.mock.method(process, 'kill', (pid, signal) => {
    calls.push(['probe', pid, signal]);
    throw Object.assign(new Error(), { code: errors.shift() });
  });
  assert.equal(await relaunch({ ...options, isAlive: undefined, env: {} }), true);
  assert.deepEqual(calls.slice(0, 4), [['probe', 123, 0], ['sleep', 500], ['probe', 123, 0], ['sleep', 1000]]);
});

test('invalid main process IDs and executable paths are rejected before polling', async () => {
  const { calls, options } = fixture();
  for (const invalid of [{ pid: 0 }, { pid: -1 }, { pid: 1.5 }, { pid: NaN }, { exe: 'Devin.exe' }, { exe: undefined }]) {
    assert.equal(await relaunch({ ...options, isAlive: assert.fail, ...invalid }), false);
  }
  assert.deepEqual(calls, []);
});
