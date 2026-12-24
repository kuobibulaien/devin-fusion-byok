'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const filename = path.resolve(__dirname, '../src/extension.cjs');
const realRequire = createRequire(filename);
const actualBackend = require('../src/runtime/backend.cjs');
const { RECEIPT } = require('../src/lifecycle/owned-settings.cjs');
const next = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, initial = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-extension-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'User/globalStorage/local.devin-fusion-byok'), extensionPath = path.join(directory, 'extension');
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(extensionPath);
  const configFile = path.join(root, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, providers: [{ id: 'cpa', name: 'CPA', models: [] }], ...initial.config }));
  const globals = { agentEnv: { 'devin-cli': { KEEP: 'user-value' } }, agentPreferences: { 'devin-cli': { model: 'native-max', effort: 'high' } }, ...initial.globals };
  const state = new Map(Object.entries(initial.state || {})), commands = new Map(), logs = [], notices = [], watchers = [], preferenceListeners = [];
  const updates = [], bridges = [];
  let disposed = 0, installed = 0, managerOptions, hostOptions, hostRefreshes = 0;
  const settings = {
    inspect: key => ({ globalValue: globals[key] }),
    get: () => { throw new Error('Merged workspace settings must not be copied into global settings'); },
    update: async (key, value) => {
      assert.ok(fs.existsSync(path.join(root, RECEIPT)));
      if (initial.failWrite) throw new Error('write denied');
      globals[key] = value; updates.push(key);
    },
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: { getConfiguration: section => section === 'http' ? { get: () => initial.httpProxy || '' } : settings,
      onDidChangeConfiguration: fn => { preferenceListeners.push(fn); return { dispose() {} }; } },
    extensions: { getExtension: id => initial.remote && id === 'codeium.windsurf' ? undefined : ({ extensionPath: '/native', packageJSON: { main: 'main.js', version: 'test' } }) },
    env: initial.remote ? { remoteName: initial.remoteName || 'ssh-remote' } : {},
    commands: { registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; } },
    window: {
      createOutputChannel: () => ({ appendLine: value => logs.push(value), show() {}, dispose() {} }),
      showInformationMessage: text => notices.push(text), showErrorMessage: text => notices.push(text),
      showQuickPick: async choices => choices[0],
    },
  };
  const identity = { service: 'devin-fusion-byok', version: '0.2.0', sourceId: 'expected', rootId: 'root' };
  const spawns = [];
  let fetchImpl = async () => new Response(JSON.stringify({ ...identity, draining: false }));
  let injectionGate = null;
  let nativeRead = async () => ({ status: 'empty', models: [] });
  const overrides = {
    vscode,
    'node:fs': { ...fs, watchFile: (_file, _options, callback) => watchers.push(callback), unwatchFile: () => {} },
    'node:child_process': { spawn: (file, args, options) => {
      spawns.push({ file, args, options });
      const child = new EventEmitter(); child.unref = () => {};
      return child;
    } },
    './config.cjs': {
      readConfig: file => JSON.parse(fs.readFileSync(file, 'utf8')),
      writeConfig: (file, value) => fs.writeFileSync(file, JSON.stringify(value)),
      importLegacy: () => ({}), discover: async () => 2, updateSidekicks() {},
    },
    './catalog.cjs': { normalizeFusionConfig: config => config, buildCatalog: config => ({ models: config.providers?.length ? ['own'] : [],
      fusions: config.providers?.length ? { 'fusion-dfbyok-selected': { label: 'CPA Fusion' }, 'fusion-dfbyok-another': { label: 'CPA Fusion Alt' } } : {} }) },
    './runtime/native-models.cjs': { readNativeModels: options => nativeRead(options) },
    './runtime/host-catalog.cjs': { installHostCatalog: options => {
      if (initial.noHostCatalog) return null;
      hostOptions = options;
      return { refresh: async () => { hostRefreshes++; }, dispose() {} };
    } },
    './runtime/backend.cjs': { runtimeIdentity: () => identity, controlFile: actualBackend.controlFile, PORT: 39842, MANAGEMENT_PROTOCOL: 1 },
    './runtime/bridge.cjs': { createLsBridge: async (_port, options) => { bridges.push(options); return { port: 4567, close() {} }; } },
    './runtime/ls-injection.cjs': { installLsInjection: async options => {
      if (initial.noLsApi) return null;
      installed++; await options.createBridge(1234);
      if (injectionGate) { const gate = injectionGate; injectionGate = null; await gate; }
      return { status: { state: 'ready' }, dispose: async () => { disposed++; } };
    } },
    './panel/model.cjs': { ...realRequire('./panel/model.cjs'), createManager: options => {
      managerOptions = options;
      return realRequire('./panel/model.cjs').createManager(options);
    } },
  };
  let remoteDisposed = 0, remoteEnsured = 0;
  if (initial.remote) overrides['./runtime/remote-tunnel.cjs'] = { installRemoteSupport: options => ({
    ensureCurrentRemoteWindowTunnel: async () => { remoteEnsured++; return initial.tunnel ? initial.tunnel(options) : 39842; }, status: () => [],
    dispose: () => { remoteDisposed++; },
  }) };
  if (initial.remoteFailure) overrides['./runtime/remote-tunnel.cjs'] = { installRemoteSupport() {
    throw Object.assign(new Error('private details'), { code: 'remote_entry_unavailable' });
  } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, process,
    AbortController, AbortSignal, setInterval, clearInterval, setTimeout: (fn, _ms) => setTimeout(fn, 0), clearTimeout,
    fetch: (...args) => fetchImpl(...args),
    require: name => Object.hasOwn(overrides, name) ? overrides[name] : realRequire(name),
  }, { filename });
  const context = { globalStorageUri: { fsPath: root }, extensionPath, subscriptions: [],
    globalState: { get: (key, fallback) => state.has(key) ? state.get(key) : fallback, update: async (key, value) => value === undefined ? state.delete(key) : state.set(key, value) } };
  t.after(async () => { await module.exports.deactivate(); context.subscriptions.forEach(value => value.dispose()); });
  return { ...module.exports, context, root, configFile, globals, state, commands, logs, notices, watchers, updates, bridges,
    preferenceListeners, managerOptions: () => managerOptions, spawns,
    setFetch: impl => { fetchImpl = impl; },
    setNativeRead: impl => { nativeRead = impl; },
    gateInjection: () => { let release; injectionGate = new Promise(resolve => { release = resolve; }); return release; },
    firePreference: (key = 'devin.acp.agentPreferences') => Promise.all(preferenceListeners.map(fn => fn({ affectsConfiguration: name => name === key }))),
    settle: async (ticks = 20) => { for (let index = 0; index < ticks; index++) await next(); },
    counts: () => ({ installed, disposed }), remoteCounts: () => ({ remoteDisposed, remoteEnsured }), host: () => ({ options: hostOptions, refreshes: hostRefreshes }) };
}
test('remote window starts a tunnel and disables its own lifecycle without native extension', async t => {
  const f = fixture(t, { remote: true }); const active = await f.activate(f.context); await f.settle();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  assert.equal(active.status().state, 'ready'); assert.equal(f.remoteCounts().remoteEnsured, 1);
  assert.equal(f.host().options.nativeMainPath, null);
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.remoteCounts().remoteDisposed, 1);
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, undefined);
});
test('failed remote initialization never reports a connecting or ready tunnel or reverts shared settings', async t => {
  const f = fixture(t, { remote: true, remoteFailure: true });
  const active = await f.activate(f.context); await f.settle();
  assert.equal(active.status().state, 'unavailable');
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.equal(f.updates.length, 0);
  assert.ok(f.logs.some(line => line.includes('remote_entry_unavailable')));
  assert.ok(!f.logs.some(line => line.includes('private details')));
});
const redirect = 'http://127.0.0.1:39842';
const unavailable = async () => { throw new Error('remote_exec_unavailable'); };
function failedRemote(t, overrides = {}) {
  return fixture(t, { remote: true, remoteName: 'wsl', tunnel: unavailable,
    globals: { agentEnv: { 'devin-cli': { WINDSURF_API_SERVER_URL: redirect, KEEP: 'user-value' } } },
    state: { managedEnv: { WINDSURF_API_SERVER_URL: redirect, NO_PROXY: 'old' },
      savedEnv: { WINDSURF_API_SERVER_URL: null, NO_PROXY: 'original' } }, ...overrides });
}
test('remote handshake gates the redirect and a later resolver event can retry after failure', async t => {
  let reject, retry;
  const f = fixture(t, { remote: true, tunnel: ({ onResolved }) => {
    if (retry) return 39842;
    retry = onResolved;
    return new Promise((_, fail) => { reject = fail; });
  } });
  const active = await f.activate(f.context); await f.settle();
  assert.equal(active.status().state, 'connecting');
  assert.equal(f.updates.length, 0);
  reject(new Error('unavailable')); await f.settle();
  assert.equal(active.status().state, 'unavailable');
  assert.equal(f.updates.length, 0);
  assert.equal(f.notices.length, 1);
  retry(); await f.settle();
  assert.equal(active.status().state, 'ready');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, redirect);
});
test('WSL failure restores only the legacy redirect, leaving model, backup and other keys intact', async t => {
  const f = failedRemote(t);
  const { readReceipt, remember, saveReceipt } = require('../src/lifecycle/owned-settings.cjs');
  const r = readReceipt(f.root, f.context.extensionPath);
  const model = 'fusion-dfbyok-selected';
  f.globals.agentPreferences['devin-cli'].model = model;
  remember(r, ['devin.acp.agentPreferences', 'devin-cli', 'model'], { exists: true, value: 'native-max' }, model);
  saveReceipt(r);
  const active = await f.activate(f.context); await f.settle();
  assert.equal(active.status().state, 'unavailable');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, undefined);
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.equal(f.globals.agentPreferences['devin-cli'].model, model);
  assert.equal(f.state.get('savedEnv').NO_PROXY, 'original');
  assert.equal(f.state.get('managedEnv').NO_PROXY, 'old');
  assert.deepEqual(readReceipt(f.root, f.context.extensionPath).changes, r.changes);
  assert.deepEqual(f.updates, ['agentEnv']);
});
test('remote failure skips a redirect in use by another window, then restores its original value', async t => {
  const f = failedRemote(t);
  const { claimRedirect } = require('../src/lifecycle/remote-redirect.cjs');
  const { readReceipt, remember, saveReceipt } = require('../src/lifecycle/owned-settings.cjs');
  const r = readReceipt(f.root, f.context.extensionPath);
  remember(r, ['devin.acp.agentEnv', 'devin-cli', 'WINDSURF_API_SERVER_URL'], { exists: true, value: 'https://original.example' }, redirect);
  saveReceipt(r);
  const release = claimRedirect(f.root);
  await f.activate(f.context); await f.settle();
  assert.equal(f.updates.length, 0);
  assert.match(f.notices[0], /其他窗口/);
  release();
  f.watchers[0](); await f.settle();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'https://original.example');
});
test('failed recovery preserves the receipt and reports failure; unowned and edited values are untouched', async t => {
  const f = failedRemote(t, { failWrite: true });
  await f.activate(f.context); await f.settle();
  assert.match(f.notices[0], /未能恢复/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 1);
  for (const other of [failedRemote(t, { state: {} }), failedRemote(t, { globals: { agentEnv: { 'devin-cli': { WINDSURF_API_SERVER_URL: 'https://user.example' } } } })]) {
    await other.activate(other.context); await other.settle();
    assert.deepEqual(other.updates, []);
  }
});
test('a new window claiming the redirect during a settings write retains it and its backup', async t => {
  const { claimRedirect, recoverRedirect } = require('../src/lifecycle/remote-redirect.cjs');
  const f = failedRemote(t);
  let release;
  const settings = {
    inspect: () => ({ globalValue: f.globals.agentEnv }),
    update: async (_, value) => {
      release ??= claimRedirect(f.root);
      f.globals.agentEnv = value;
    },
  };
  const result = await recoverRedirect({ context: f.context, settings, target: 1, url: redirect });
  assert.equal(result, 'shared');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, redirect);
  assert.equal(f.state.get('savedEnv').WINDSURF_API_SERVER_URL, null);
  release();
});
test('a live tunnel loss restores only our redirect and waits for a fresh resolver event', async t => {
  let events;
  const f = fixture(t, { remote: true, tunnel: options => { events = options; return 39842; } });
  const active = await f.activate(f.context); await f.settle();
  assert.equal(active.status().state, 'ready');
  events.onLost(); await f.settle();
  assert.equal(active.status().state, 'unavailable');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, undefined);
  assert.equal(f.remoteCounts().remoteEnsured, 1);
  events.onResolved(); await f.settle();
  assert.equal(active.status().state, 'ready');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, redirect);
});
test('a late tunnel success after unload never installs a redirect', async t => {
  let ready;
  const f = fixture(t, { remote: true, tunnel: () => new Promise(resolve => { ready = resolve; }) });
  await f.activate(f.context); await f.settle();
  await f.deactivate(); ready(39842); await f.settle();
  assert.equal(f.updates.length, 0);
});
test('activation and home edits refresh the host catalog, and disabled/unloaded hooks stop injecting', async t => {
  const f = fixture(t); await f.activate(f.context);
  assert.equal(f.host().options.nativeMainPath, '/native/main.js');
  assert.equal(f.host().options.isEnabled(), true);
  assert.equal(f.host().options.getCatalog().models.length, 1);
  assert.equal(f.host().refreshes, 1);
  await f.managerOptions().afterChange('setHomeModels');
  assert.equal(f.host().refreshes, 2);
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.host().options.isEnabled(), false);
  assert.equal(f.host().refreshes, 3);
  await f.deactivate();
  assert.equal(f.host().options.isEnabled(), false);
});
test('a local window without the LS API stays active through the host catalog', async t => {
  const f = fixture(t, { noLsApi: true });
  const active = await f.activate(f.context);
  assert.deepEqual(f.notices, []);
  assert.ok(f.logs.some(line => JSON.parse(line).event === 'activated'));
  assert.equal(active.status().state, 'host-catalog');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, redirect);
  assert.ok(f.host().refreshes >= 1);
  const before = f.logs.length;
  f.watchers[0](); await f.settle();
  assert.ok(!f.logs.slice(before).some(line => ['error', 'activated'].includes(JSON.parse(line).event)));
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, undefined);
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
});
test('a local window without either model API reports one activation failure', async t => {
  const f = fixture(t, { noLsApi: true, noHostCatalog: true });
  await f.activate(f.context);
  assert.equal(f.notices.length, 1);
  assert.ok(f.logs.some(line => JSON.parse(line).code === 'operation_failed'));
  assert.ok(!f.logs.some(line => JSON.parse(line).event === 'activated'));
});
test('normal window unload restores its LS hook without reverting shared CLI environment', async t => {
  const f = fixture(t); await f.activate(f.context);
  assert.equal(f.counts().installed, 1);
  await f.deactivate();
  assert.equal(f.counts().disposed, 1);
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.ok(!f.logs.some(line => line.includes('error')));
});
function writeHostState(root, disabled) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(path.dirname(root), 'state.vscdb'));
  db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('extensionsIdentifiers/disabled', JSON.stringify(disabled.map(id => ({ id }))));
  db.close();
}
test('disabling in the extension manager restores owned env on unload, keeping the plugin enabled for next time', async t => {
  const f = fixture(t); await f.activate(f.context);
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  writeHostState(f.root, ['github.copilot-chat', 'Local.Devin-Fusion-BYOK']);
  await f.deactivate();
  assert.equal(f.counts().disposed, 1);
  assert.ok(!Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'));
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.notEqual(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).enabled, false, 'the panel switch is not flipped');
});
test('an unrelated disabled list or an unreadable database keeps the shared env on unload', async t => {
  const f = fixture(t); await f.activate(f.context);
  writeHostState(f.root, ['github.copilot-chat']);
  await f.deactivate();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  const g = fixture(t); await g.activate(g.context);
  fs.writeFileSync(path.join(path.dirname(g.root), 'state.vscdb'), 'not a database');
  await g.deactivate();
  assert.equal(g.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
});
test('explicit disable restores owned env and any own Fusion selection, preserving native preference fields', async t => {
  const f = fixture(t); await f.activate(f.context);
  await f.commands.get('devinFusionByok.selectFusion')();
  f.globals.agentPreferences['devin-cli'].model = 'fusion-dfbyok-native-sidekick';
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.counts().disposed, 1);
  assert.ok(!Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'));
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'native-max');
  assert.equal(f.globals.agentPreferences['devin-cli'].effort, 'high');
  assert.equal(f.state.has('savedEnv'), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 0);
});
test('disable preserves subsequent user choices for native model and server URL', async t => {
  const f = fixture(t); await f.activate(f.context); await f.commands.get('devinFusionByok.selectFusion')();
  f.globals.agentPreferences['devin-cli'].model = 'gpt-native-chosen';
  f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL = 'https://user.example';
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'gpt-native-chosen');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'https://user.example');
});
test('another window disabling stops catalog injection immediately and releases the hook on file notification', async t => {
  const f = fixture(t); await f.activate(f.context);
  assert.equal(f.bridges[0].getCatalog().models.length, 1);
  const config = JSON.parse(fs.readFileSync(f.configFile)); config.enabled = false; fs.writeFileSync(f.configFile, JSON.stringify(config));
  assert.equal(f.bridges[0].getCatalog().models.length, 0);
  f.watchers[0](); await next();
  assert.equal(f.counts().disposed, 1);
});
test('refreshing models while disabled does not re-enable routing', async t => {
  const f = fixture(t, { config: { enabled: false } }); await f.activate(f.context);
  await f.commands.get('devinFusionByok.refreshModels')();
  assert.equal(f.counts().installed, 0);
  assert.deepEqual(f.updates, []);
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).enabled, false);
});
test('legacy env originals migrate without mutating frozen configuration values', async t => {
  const nativeEnv = Object.freeze({ WINDSURF_API_SERVER_URL: 'http://127.0.0.1:39842', HTTPS_PROXY: 'http://legacy-proxy', KEEP: 'keep' });
  const f = fixture(t, { globals: { agentEnv: Object.freeze({ 'devin-cli': nativeEnv }) },
    state: { managedEnv: { WINDSURF_API_SERVER_URL: 'http://127.0.0.1:39842', HTTPS_PROXY: 'http://legacy-proxy' },
      savedEnv: { WINDSURF_API_SERVER_URL: 'https://before-plugin.example', HTTPS_PROXY: null } } });
  await f.activate(f.context);
  assert.equal(f.globals.agentEnv['devin-cli'].HTTPS_PROXY, undefined);
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'https://before-plugin.example');
  assert.equal(nativeEnv.HTTPS_PROXY, 'http://legacy-proxy');
});
test('an official Fusion reset at startup restores the remembered own combination', async t => {
  const f = fixture(t, { config: { defaultFusionUid: 'fusion-dfbyok-selected' },
    globals: { agentPreferences: { 'devin-cli': { model: 'fusion-official-claude', effort: 'high' } } } });
  await f.activate(f.context);
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
  assert.equal(f.globals.agentPreferences['devin-cli'].effort, 'high');
  const receipt = JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT), 'utf8'));
  assert.equal(receipt.changes.find(change => change.path[0] === 'devin.acp.agentPreferences').managed, 'fusion-dfbyok-selected');
});
test('a mid-session official reset re-selects the remembered combination without a write loop', async t => {
  const f = fixture(t, { config: { defaultFusionUid: 'fusion-dfbyok-selected' } });
  await f.activate(f.context);
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'native-max');
  f.globals.agentPreferences['devin-cli'].model = 'fusion-official-claude';
  await f.firePreference();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
  const writes = f.updates.length;
  await f.firePreference();
  await f.settle();
  assert.equal(f.updates.length, writes);
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
});
test('plain native and plain own model selections are never overwritten', async t => {
  const f = fixture(t, { config: { defaultFusionUid: 'fusion-dfbyok-selected' } });
  await f.activate(f.context);
  for (const plain of ['native-max', 'dfbyok-plain-model', 'swe-2-max']) {
    f.globals.agentPreferences['devin-cli'].model = plain;
    const writes = f.updates.length;
    await f.firePreference();
    await f.settle();
    assert.equal(f.globals.agentPreferences['devin-cli'].model, plain);
    assert.equal(f.updates.length, writes);
  }
});
test('a stale or absent remembered combination never replaces an official or missing selection', async t => {
  for (const config of [{ defaultFusionUid: 'fusion-dfbyok-removed' }, { providers: [], defaultFusionUid: 'fusion-dfbyok-selected' }, {}]) {
    const f = fixture(t, { config, globals: { agentPreferences: { 'devin-cli': { model: 'fusion-official' } } } });
    await f.activate(f.context);
    await f.firePreference();
    await f.settle();
    assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-official');
  }
});
test('a saved own Fusion selection survives an official reset across reload', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.commands.get('devinFusionByok.selectFusion')();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).defaultFusionUid, 'fusion-dfbyok-selected');
  await f.deactivate();
  f.globals.agentPreferences['devin-cli'].model = 'fusion-official-claude';
  await f.activate(f.context);
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
});
test('a remembered combination saved by another window applies on the config notification', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  const current = JSON.parse(fs.readFileSync(f.configFile));
  current.defaultFusionUid = 'fusion-dfbyok-selected';
  fs.writeFileSync(f.configFile, JSON.stringify(current));
  f.globals.agentPreferences['devin-cli'].model = 'fusion-official';
  f.watchers[0]();
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
});
test('preference reconciliation stays inert while disabled and after unload', async t => {
  const f = fixture(t, { config: { enabled: false, defaultFusionUid: 'fusion-dfbyok-selected' },
    globals: { agentPreferences: { 'devin-cli': { model: 'fusion-official' } } } });
  await f.activate(f.context);
  await f.firePreference();
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-official');
  const enabled = fixture(t, { config: { defaultFusionUid: 'fusion-dfbyok-selected' } });
  await enabled.activate(enabled.context);
  await enabled.deactivate();
  enabled.globals.agentPreferences['devin-cli'].model = 'fusion-official';
  const writes = enabled.updates.length;
  await enabled.firePreference();
  await enabled.settle();
  assert.equal(enabled.globals.agentPreferences['devin-cli'].model, 'fusion-official');
  assert.equal(enabled.updates.length, writes);
});
test('a native preference event with a valid own Fusion records it as the remembered default', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  const writes = () => f.updates.filter(key => key === 'agentPreferences').length;
  f.globals.agentPreferences['devin-cli'].model = 'fusion-dfbyok-selected';
  await f.firePreference();
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).defaultFusionUid, 'fusion-dfbyok-selected');
  assert.equal(writes(), 0);
  f.globals.agentPreferences['devin-cli'].model = 'fusion-dfbyok-another';
  await f.firePreference();
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).defaultFusionUid, 'fusion-dfbyok-another');
  delete f.globals.agentPreferences['devin-cli'].model;
  await f.firePreference();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-another');
  await f.firePreference('devin.acp.agentEnv');
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-another');
});
test('re-enabling from the panel re-arms reconciliation after a disable', async t => {
  const f = fixture(t, { config: { defaultFusionUid: 'fusion-dfbyok-selected' } });
  await f.activate(f.context);
  const { write, afterChange } = f.managerOptions();
  write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: false });
  await afterChange('setEnabled');
  assert.equal(f.counts().disposed, 1);
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'native-max');
  write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: true });
  await afterChange('setEnabled');
  assert.equal(f.counts().installed, 2);
  f.globals.agentPreferences['devin-cli'].model = 'fusion-official-claude';
  await f.firePreference();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
});
test('the panel reports the remembered combination while the current selection is a plain model', async t => {
  const f = fixture(t, { config: { defaultFusionUid: 'fusion-dfbyok-selected' } });
  await f.activate(f.context);
  assert.equal(f.managerOptions().selectedFusion(), 'fusion-dfbyok-selected');
  f.globals.agentPreferences['devin-cli'].model = 'fusion-official';
  assert.equal(f.managerOptions().selectedFusion(), 'fusion-official');
  f.globals.agentPreferences['devin-cli'].model = 'dfbyok-plain';
  assert.equal(f.managerOptions().selectedFusion(), 'fusion-dfbyok-selected');
});

const oldRuntimeHealth = idle => ({ service: 'devin-fusion-byok', version: '0.1.0', sourceId: 'old', rootId: 'root',
  instanceId: 'old-1', managementProtocol: 1, activeRequests: idle ? 0 : 4, draining: false });
const newRuntimeHealth = { service: 'devin-fusion-byok', version: '0.2.0', sourceId: 'expected', rootId: 'root',
  instanceId: 'new-1', managementProtocol: 1, activeRequests: 0, draining: false };
test('a same-version runtime with a different proxy is replaced after idle using the editor proxy', async t => {
  const f = fixture(t, { httpProxy: 'http://127.0.0.1:7897' });
  const old = { ...newRuntimeHealth, networkId: 'previous-network', instanceId: 'previous-network-runtime' };
  fs.writeFileSync(actualBackend.controlFile(f.root), JSON.stringify({ ...old, token: 'c'.repeat(64) }), { mode: 0o600 });
  let busy = true, shutdowns = 0, gone = false;
  f.setFetch(async url => {
    if (url.endsWith('/_runtime/shutdown')) { shutdowns++; return new Response('{"stopping":true}'); }
    if (busy) return new Response(JSON.stringify({ ...old, activeRequests: 1 }));
    if (!shutdowns) return new Response(JSON.stringify(old));
    if (!gone) { gone = true; throw new Error('Connection refused'); }
    return new Response(JSON.stringify(newRuntimeHealth));
  });
  await f.activate(f.context);
  assert.equal(shutdowns, 0, 'active model requests are preserved');
  assert.equal(f.spawns.length, 0);
  busy = false;
  await f.settle(80);
  assert.equal(shutdowns, 1);
  assert.equal(f.spawns.length, 1);
  assert.equal(f.spawns[0].options.env.HTTPS_PROXY, 'http://127.0.0.1:7897/');
  assert.equal(f.spawns[0].options.env.NODE_USE_ENV_PROXY, '1');
});
test('a busy older runtime lets activation finish and upgrades in the background once it idles', async t => {
  const f = fixture(t);
  fs.writeFileSync(actualBackend.controlFile(f.root), JSON.stringify({ ...oldRuntimeHealth(true), token: 'b'.repeat(64) }), { mode: 0o600 });
  let busy = true, shutdowns = 0, gone = false;
  f.setFetch(async url => {
    if (url.endsWith('/_runtime/shutdown')) { shutdowns++; return new Response('{"stopping":true}'); }
    if (busy) return new Response(JSON.stringify(oldRuntimeHealth(false)));
    if (shutdowns === 0) return new Response(JSON.stringify(oldRuntimeHealth(true)));
    if (!gone) { gone = true; throw new Error('Connection refused'); }
    return new Response(JSON.stringify(newRuntimeHealth));
  });
  await f.activate(f.context);
  assert.equal(f.counts().installed, 1, 'activation finishes the hook while the old runtime is busy');
  assert.equal(f.logs.filter(line => line.includes('runtime-update-pending')).length, 1);
  assert.ok(f.logs.some(line => line.includes('runtime-update-pending') && line.includes('0.1.0')));
  assert.equal(f.spawns.length, 0);
  assert.equal(shutdowns, 0);
  busy = false;
  await f.settle(80);
  assert.equal(shutdowns, 1);
  assert.equal(f.spawns.length, 1);
  assert.ok(!f.logs.some(line => line.includes('runtime-upgrade-error')));
});
test('unloading while the old runtime stays busy aborts the background upgrade', async t => {
  const f = fixture(t);
  let shutdowns = 0;
  f.setFetch(async url => {
    if (url.endsWith('/_runtime/shutdown')) { shutdowns++; return new Response('{"stopping":true}'); }
    return new Response(JSON.stringify(oldRuntimeHealth(false)));
  });
  await f.activate(f.context);
  assert.equal(f.counts().installed, 1);
  await f.deactivate();
  await f.settle(30);
  assert.equal(f.counts().disposed, 1);
  assert.equal(f.spawns.length, 0);
  assert.equal(shutdowns, 0);
  assert.ok(!f.logs.some(line => line.includes('runtime-upgrade-error')));
});
test('a runtime owned by another storage root fails activation before any hook installs', async t => {
  const f = fixture(t);
  f.setFetch(async () => new Response(JSON.stringify({ ...oldRuntimeHealth(true), rootId: 'other-root' })));
  await f.activate(f.context);
  assert.equal(f.counts().installed, 0);
  assert.equal(f.spawns.length, 0);
  assert.ok(f.logs.some(line => line.includes('different_storage')));
});
test('a cold-start failure still gates activation and installs no hook', async t => {
  const f = fixture(t);
  f.setFetch(async () => { throw new Error('Connection refused'); });
  await f.activate(f.context);
  assert.equal(f.counts().installed, 0);
  assert.equal(f.spawns.length, 1);
  assert.ok(f.logs.some(line => line.includes('startup_failed')));
});
test('another window re-enabling after a shared disable reinstalls the hook exactly once', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  assert.equal(f.counts().installed, 1);
  const current = JSON.parse(fs.readFileSync(f.configFile));
  fs.writeFileSync(f.configFile, JSON.stringify({ ...current, enabled: false }));
  f.watchers[0]();
  await f.settle();
  assert.equal(f.counts().disposed, 1);
  fs.writeFileSync(f.configFile, JSON.stringify({ ...current, enabled: true }));
  f.watchers[0](); f.watchers[0](); f.watchers[0]();
  await f.settle(40);
  assert.equal(f.counts().installed, 2);
  f.watchers[0]();
  await f.settle();
  assert.equal(f.counts().installed, 2);
  assert.equal(f.spawns.length, 0);
});
test('a config notification after unload never resurrects the hook', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.deactivate();
  f.watchers[0]();
  await f.settle();
  assert.equal(f.counts().installed, 1);
  assert.equal(f.counts().disposed, 1);
});
test('native model observations from the bridge reach the panel and hide persists to shared config', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  f.bridges[0].onNativeModels([{ uid: 'swe-2-max', label: 'Official SWE', disabled: false },
    { uid: 'claude-x', label: 'Claude X', disabled: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.managerOptions().nativeModels())), [
    { uid: 'swe-2-max', label: 'Official SWE', disabled: false, isModelRouter: false, harnessUids: [] },
    { uid: 'claude-x', label: 'Claude X', disabled: true, isModelRouter: false, harnessUids: [] }]);
  const manager = realRequire('./panel/model.cjs').createManager(f.managerOptions());
  const state = await manager.dispatch('setNativeModelHidden', { uid: 'swe-2-max', hidden: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.configFile)).hiddenNativeModelUids, ['swe-2-max']);
  assert.equal(state.nativeModels.find(entry => entry.uid === 'swe-2-max').hidden, true);
});

test('unloading while LS injection is deferred disposes the late connection instead of resurrecting it', async t => {
  const f = fixture(t);
  const release = f.gateInjection();
  const activation = f.activate(f.context);
  await f.settle(40);
  assert.equal(f.counts().installed, 1, 'injection started but has not resolved');
  assert.equal(f.counts().disposed, 0);
  await f.deactivate();
  release();
  await activation;
  await f.settle(10);
  assert.equal(f.counts().disposed, 1, 'the deferred connection is disposed, never assigned');
  f.watchers[0]();
  await f.settle();
  assert.equal(f.counts().installed, 1, 'no resurrection after unload');
});

test('backend sync hydrates the actual extension manager without LS observations and replaces empty snapshots', async t => {
  const f = fixture(t);
  const record = { uid: 'swe-2-high', label: 'SWE-2 High', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] };
  const official = { uid: 'fusion-lead-a-sidekick-swe-2-high', label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'],
    sidekickDimension: { order: 2, name: 'SWE-2 High' } };
  f.setNativeRead(async () => ({ status: 'ready', models: [record, official] }));
  await f.activate(f.context); await f.settle();
  const manager = realRequire('./panel/model.cjs').createManager(f.managerOptions());
  const state = await manager.dispatch('ready');
  assert.equal(state.nativeCatalogStatus, 'ready');
  const sweRow = state.nativeModels.find(m => m.uid === record.uid);
  assert.ok(sweRow);
  assert.equal(sweRow.eligible, true);
  f.setNativeRead(async () => ({ status: 'empty', models: [] }));
  assert.equal((await manager.dispatch('refreshNativeModels')).nativeModels.length, 0);
});

test('late backend sync cannot publish after unload', async t => {
  const f = fixture(t); let release;
  f.setNativeRead(() => new Promise(resolve => { release = resolve; }));
  await f.activate(f.context); await f.settle();
  await f.deactivate();
  release({ status: 'ready', models: [{ uid: 'late', label: 'Late', disabled: false, isModelRouter: false, harnessUids: [] }] });
  await f.settle();
  assert.equal(f.managerOptions().nativeModels().length, 0);
});
