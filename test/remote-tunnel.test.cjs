'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { spawn } = require('node:child_process');
const { locationToAuthority, injectSshRemoteForwardArgs, createRemoteTunnelManager } = require('../src/runtime/remote-tunnel.cjs');
function adapter(command, args, home) {
  const proc = spawn(command, args, { env: { PATH: process.env.PATH, HOME: home, VSCODE_CLI_EXE: path.join(home, 'missing-cli') } });
  function stream(source) { return { onDidReceiveMessage(fn) { source.on('data', fn); return { dispose: () => source.off('data', fn) }; } }; }
  return { stdin: proc.stdin, stdout: stream(proc.stdout), stderr: stream(proc.stderr), onExit: new Promise(resolve => proc.once('exit', (status, signal) => resolve({ status, signal }))) };
}
function storage(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-tunnel-'));
  fs.writeFileSync(path.join(root, 'runtime-control.json'), JSON.stringify({ rootId: 'root-test' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function setup(t, listener) {
  const root = storage(t);
  return new Promise(resolve => listener.listen(0, '127.0.0.1', () => {
    const workspace = { getRemoteExecServer: async () => ({ spawn: async (cmd, args) => adapter(cmd, args, root) }) };
    const manager = createRemoteTunnelManager({ root, workspace, port: listener.address().port, vscode: { workspace: { workspaceFolders: [{ uri: { scheme: 'vscode-remote', authority: 'ssh-remote+host' } }] } } });
    t.after(() => { manager.dispose(); listener.close(); }); resolve(manager);
  }));
}
function get(port, pathname = '/') { return new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: pathname }, res => { let text = ''; res.on('data', data => { text += data; }); res.on('end', () => resolve(text)); }).on('error', reject); }); }
function hostInstall(load, resolve = entry => entry, timer = setTimeout) {
  const module = { exports: {} };
  const source = fs.readFileSync(require.resolve('../src/runtime/remote-tunnel.cjs'), 'utf8');
  vm.runInNewContext(source, { module, Buffer, setTimeout: timer, clearTimeout,
    require(name) {
      if (name === 'node:child_process') return load(null, 'node:child_process');
      if (name !== 'node:module') return require(name);
      return { createRequire: entry => Object.assign(key => load(entry, key), { resolve }) };
    } });
  return module.exports.installRemoteSupport;
}

test('authorities and ssh arguments are precise and idempotent', () => {
  assert.equal(locationToAuthority({ kind: 'ssh', alias: 'box' }), 'ssh-remote+box');
  assert.equal(locationToAuthority({ kind: 'wsl', distro: 'Debian' }), 'wsl+Debian');
  assert.throws(() => locationToAuthority({ kind: 'cloud' }));
  const args = ['-v', '-T', '-D', '1234', 'host']; const result = injectSshRemoteForwardArgs(args);
  assert.deepEqual(result, ['-v', '-T', '-o', 'ExitOnForwardFailure=no', '-R', '127.0.0.1:39842:127.0.0.1:39842', '-D', '1234', 'host']);
  assert.deepEqual(injectSshRemoteForwardArgs(result), result); assert.deepEqual(args, ['-v', '-T', '-D', '1234', 'host']);
});
test('stdio tunnel multiplexes real requests and strict mode refuses occupied port', async t => {
  const server = http.createServer((req, res) => { if (req.url === '/health') { res.end('{}'); return; } res.end(req.url); });
  const manager = await setup(t, server);
  await assert.rejects(manager.ensureCurrentRemoteWindowTunnel(), /port_in_use/);
  const [one, two] = await Promise.all([manager.ensureTunnel('ssh-remote+host'), manager.ensureTunnel('ssh-remote+host')]);
  assert.equal(one, two); assert.notEqual(one, server.address().port);
  assert.deepEqual(await Promise.all([get(one, '/first'), get(one, '/second')]), ['/first', '/second']);
  assert.equal(manager.status()[0].mode, 'stdio');
});
test('direct mode requires matching service and root', async t => {
  let probes = 0;
  const server = http.createServer((_req, res) => { probes++; res.end(JSON.stringify({ service: 'devin-fusion-byok', rootId: 'root-test' })); });
  const manager = await setup(t, server);
  assert.equal(await manager.ensureCurrentRemoteWindowTunnel(), server.address().port);
  assert.equal(await manager.resolveRemoteServerUrl({ kind: 'ssh', alias: 'host' }), `http://127.0.0.1:${server.address().port}`);
  assert.equal(probes, 2);
});

test('SSH spawn and resolver wrappers are scoped, reversible and do not wait for tunnel setup', async () => {
  const calls = [], registrations = [];
  const child = { spawn(...args) { calls.push(args); return 'spawned'; } };
  const workspace = { registerRemoteAuthorityResolver(prefix, resolver) { registrations.push({ prefix, resolver }); return 'registered'; },
    getRemoteExecServer() { throw new Error('not ready'); } };
  const installRemoteSupport = hostInstall((_entry, key) => key === 'vscode' ? { workspace } : child);
  const originalSpawn = child.spawn, originalRegister = workspace.registerRemoteAuthorityResolver;
  const handle = installRemoteSupport({ vscode: { workspace: {} }, opensshMainPath: '/ssh/main.js', root: '/missing' });
  const args = ['-v', '-T', '-D', '1234'];
  child.spawn('ssh', args, { env: {} }); assert.equal(calls[0][1], args);
  child.spawn('ssh', args, { env: { SSH_ASKPASS: '/askpass' } }); assert.ok(calls[1][1].includes('-R'));
  const resolver = { async resolve() { return 'resolved'; } };
  assert.equal(workspace.registerRemoteAuthorityResolver('ssh-remote', resolver), 'registered');
  assert.equal(await registrations[0].resolver.resolve('ssh-remote+host'), 'resolved');
  handle.dispose(); assert.equal(child.spawn, originalSpawn); assert.equal(workspace.registerRemoteAuthorityResolver, originalRegister);
});

test('WSL resolver fallback handles empty windows, CRLF and direct reprobes', async t => {
  const registrations = [], calls = [], root = storage(t);
  const makeWorkspace = () => ({ registerRemoteAuthorityResolver(prefix, resolver) { registrations.push({ prefix, resolver }); },
    async getRemoteExecServer(authority) { calls.push(authority); return { async spawn() { return {
      stdin: { end() {}, write() {} }, stdout: { onDidReceiveMessage(fn) { setImmediate(() => fn(Buffer.from('READY:39842:direct\r\n'))); return { dispose() {} }; } },
      stderr: { onDidReceiveMessage() { return { dispose() {} }; } }, onExit: new Promise(() => {}),
    }; } }; } });
  const ssh = makeWorkspace(), wsl = makeWorkspace(), sshOriginal = ssh.registerRemoteAuthorityResolver, wslOriginal = wsl.registerRemoteAuthorityResolver;
  const child = { spawn() {} };
  const installRemoteSupport = hostInstall((file, key) => key === 'vscode' ? { workspace: file === '/wsl' ? wsl : ssh } : child);
  const handle = installRemoteSupport({ vscode: { workspace: {} }, opensshMainPath: '/ssh', wslMainPath: '/wsl', root });
  wsl.registerRemoteAuthorityResolver('wsl', { async resolve() { return 'ok'; } });
  assert.equal(await registrations[0].resolver.resolve('wsl+Debian'), 'ok');
  assert.equal(await handle.ensureCurrentRemoteWindowTunnel(), 39842);
  assert.equal(await handle.resolveRemoteServerUrl({ kind: 'wsl', distro: 'Debian' }), 'http://127.0.0.1:39842');
  assert.equal(calls.length, 2); assert.ok(calls.every(value => value === 'wsl+Debian'));
  handle.dispose(); assert.equal(ssh.registerRemoteAuthorityResolver, sshOriginal); assert.equal(wsl.registerRemoteAuthorityResolver, wslOriginal);
});

test('resolve Devin extensionless entry before the host intercepts its vscode require', t => {
  const root = storage(t), main = path.join(root, 'extension');
  fs.writeFileSync(main + '.js', 'throw new Error("native extension must not be loaded");');
  const workspace = { getRemoteExecServer() {}, registerRemoteAuthorityResolver() {} };
  const child = { spawn() {} };
  const calls = [];
  const installRemoteSupport = hostInstall((entry, key) => {
    if (key === 'vscode') fs.realpathSync(entry); // Patched host loader uses real paths for extension lookup.
    calls.push([entry, key]);
    return key === 'vscode' ? { workspace } : child;
  }, entry => createRequire(entry).resolve(entry));
  const handle = installRemoteSupport({ vscode: { workspace: {} }, opensshMainPath: main, root });
  t.after(() => handle.dispose());
  const entry = fs.realpathSync(main + '.js');
  assert.deepEqual(calls, [[null, 'node:child_process'], [entry, 'vscode']]);
});

test('a read-only resolver does not disable the working SSH hook and both restore on disposal', () => {
  const child = { spawn() {} };
  const ssh = { getRemoteExecServer() {}, registerRemoteAuthorityResolver() {} };
  const wsl = { getRemoteExecServer() {}, registerRemoteAuthorityResolver() {} };
  Object.defineProperty(wsl, 'registerRemoteAuthorityResolver', { writable: false });
  const spawnDescriptor = Object.getOwnPropertyDescriptor(child, 'spawn');
  const sshDescriptor = Object.getOwnPropertyDescriptor(ssh, 'registerRemoteAuthorityResolver');
  const installRemoteSupport = hostInstall((file, key) => key === 'vscode' ? { workspace: file === '/wsl' ? wsl : ssh } : child);
  const options = { vscode: { workspace: {} }, opensshMainPath: '/ssh', wslMainPath: '/wsl', root: '/missing' };
  const handle = installRemoteSupport(options);
  assert.notEqual(child.spawn, spawnDescriptor.value);
  assert.notEqual(ssh.registerRemoteAuthorityResolver, sshDescriptor.value);
  handle.dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptor(ssh, 'registerRemoteAuthorityResolver'), sshDescriptor);
  assert.deepEqual(Object.getOwnPropertyDescriptor(child, 'spawn'), spawnDescriptor);
});

test('SSH without proposed APIs needs a live, confirmed -R for this destination, never WSL', async t => {
  const calls = [], logs = [], root = storage(t);
  const child = { spawn(cmd, args) { calls.push(args); return Object.assign(new EventEmitter(), { stderr: new EventEmitter() }); } };
  const original = child.spawn;
  const install = hostInstall((entry, key) => {
    if (key === 'node:child_process') return child;
    throw new Error('sensitive path must not be logged');
  });
  const uri = { scheme: 'vscode-remote', authority: 'ssh-remote+box' };
  const vscode = { env: { remoteName: 'ssh-remote' }, workspace: { workspaceFolders: [{ uri }] } };
  let lost = 0;
  const handle = install({ vscode, root, opensshMainPath: '/ssh', log: (...args) => logs.push(args), onLost: () => lost++ });
  t.after(() => handle.dispose());
  const check = () => handle.ensureCurrentRemoteWindowTunnel();
  await assert.rejects(check(), /remote_exec_unavailable/);
  const launch = host => child.spawn('ssh', ['-v', '-T', '-D', '1234', '--', host, 'bash -s'], { env: { SSH_ASKPASS: 'ask' } });
  const success = 'debug1: remote forward success for: listen 127.0.0.1:39842, connect 127.0.0.1:39842\r\n';
  const other = launch('other'); other.stderr.emit('data', success);
  const failed = launch('box'); failed.stderr.emit('data', success.replace('success', 'failure'));
  failed.stderr.emit('data', success);
  assert.ok(calls[0].includes('-R'));
  await assert.rejects(check(), /remote_exec_unavailable/);
  const proc = launch('box');
  proc.stderr.emit('data', success.slice(0, 20)); proc.stderr.emit('data', Buffer.from(success.slice(20)));
  assert.equal(await check(), 39842);
  vscode.workspace.workspaceFolders = [];
  await assert.rejects(check(), /remote_authority_unavailable/);
  vscode.workspace.workspaceFolders = [{ uri }];
  vscode.env.remoteName = 'wsl'; uri.authority = 'wsl+Debian';
  await assert.rejects(check(), /remote_exec_unavailable/);
  vscode.env.remoteName = 'ssh-remote'; uri.authority = 'ssh-remote+box';
  proc.emit('exit', 1);
  assert.equal(lost, 1);
  await assert.rejects(check(), /remote_exec_unavailable/);
  assert.doesNotMatch(JSON.stringify(logs), /sensitive/);
  handle.dispose();
  assert.equal(child.spawn, original);
  assert.equal(failed.stderr.listenerCount('data'), 0);
});

test('a missing ExecServer method fails a WSL check even if SSH is installed', async t => {
  const install = hostInstall((entry, key) => key === 'vscode' ? { workspace: {} } : { spawn() {} });
  const vscode = { env: { remoteName: 'wsl' }, workspace: { workspaceFile: { scheme: 'vscode-remote', authority: 'wsl+Debian' } } };
  const handle = install({ vscode, root: storage(t), opensshMainPath: '/ssh', wslMainPath: '/wsl' });
  t.after(() => handle.dispose());
  await assert.rejects(handle.ensureCurrentRemoteWindowTunnel(), /remote_exec_unavailable/);
});

test('hosted SSH uses only a confirmed matching forward when the proposed RPC is denied', async t => {
  const child = { spawn: () => Object.assign(new EventEmitter(), { stderr: new EventEmitter() }) };
  const workspace = { getRemoteExecServer() { throw new Error('denied'); } };
  const install = hostInstall((entry, key) => key === 'vscode' ? { workspace } : child);
  const handle = install({ vscode: { env: {}, workspace: {} }, root: storage(t), opensshMainPath: '/ssh' });
  t.after(() => handle.dispose());
  const ssh = { kind: 'ssh', alias: 'box' };
  assert.equal(await handle.resolveRemoteServerUrl(ssh), null);
  const proc = child.spawn('ssh', ['-v', '-T', '-D', '1234', '--', 'box'], { env: { SSH_ASKPASS: 'ask' } });
  proc.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:39842, connect 127.0.0.1:39842\n');
  assert.equal(await handle.resolveRemoteServerUrl(ssh), 'http://127.0.0.1:39842');
  assert.equal(await handle.resolveRemoteServerUrl({ kind: 'wsl', distro: 'box' }), null);
  assert.equal(await handle.resolveRemoteServerUrl({ kind: 'ssh', alias: 'other' }), null);
  proc.emit('close');
  assert.equal(await handle.resolveRemoteServerUrl(ssh), null);
});

test('confirmed SSH is still usable when ExecServer stalls; the timeout retires the pending request', async t => {
  let timeout;
  const child = { spawn: () => Object.assign(new EventEmitter(), { stderr: new EventEmitter() }) };
  const workspace = { getRemoteExecServer: () => new Promise(() => {}) };
  const install = hostInstall((entry, key) => key === 'vscode' ? { workspace } : child, undefined, fn => { timeout = fn; return {}; });
  const vscode = { workspace: {}, env: { remoteName: 'ssh-remote', remoteAuthority: 'ssh-remote+box' } };
  const handle = install({ vscode, root: storage(t), opensshMainPath: '/ssh' });
  t.after(() => handle.dispose());
  const check = handle.ensureCurrentRemoteWindowTunnel();
  const proc = child.spawn('ssh', ['-v', '-T', '-D', '1234', '--', 'box'], { env: { SSH_ASKPASS: 'ask' } });
  proc.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:39842, connect 127.0.0.1:39842\n');
  timeout();
  assert.equal(await check, 39842);
  assert.equal(handle.status().length, 0);
});

test('deadline covers stalled ExecServer and spawn RPCs and closes a late child', async t => {
  const root = storage(t);
  for (const stage of ['get', 'spawn']) {
    let timeout, finish, ended = 0, spawned = 0;
    const pending = new Promise(resolve => { finish = resolve; });
    const server = { spawn() { spawned++; return pending; } };
    const workspace = { getRemoteExecServer: () => stage === 'get' ? pending : server };
    const install = hostInstall((_, key) => key === 'vscode' ? { workspace } : { spawn() {} },
      undefined, fn => { timeout = fn; return {}; });
    const vscode = { env: { remoteName: 'wsl' }, workspace: { workspaceFile: { scheme: 'vscode-remote', authority: 'wsl+Debian' } } };
    const handle = install({ vscode, root, wslMainPath: '/wsl' });
    const check = handle.ensureCurrentRemoteWindowTunnel();
    await new Promise(resolve => setImmediate(resolve));
    timeout();
    await assert.rejects(check, /remote_tunnel_timeout/);
    finish(stage === 'get' ? server : { stdin: { end() { ended++; } }, onExit: Promise.resolve() });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(spawned, stage === 'get' ? 0 : 1);
    assert.equal(ended, spawned);
    assert.equal(handle.status().length, 0);
    handle.dispose();
  }
});

test('throwing SSH API getter leaves a usable WSL resolver and no leaked spawn wrapper', async t => {
  const root = storage(t), child = { spawn() {} }, original = child.spawn;
  const bad = { get workspace() { throw new Error('denied'); } };
  const good = { async getRemoteExecServer(authority) {
    assert.equal(authority, 'wsl+Debian');
    return { async spawn() { return {
      stdin: { end() {} }, stdout: { onDidReceiveMessage(fn) { fn(Buffer.from('READY:39842:direct\n')); } },
      onExit: new Promise(() => {}),
    }; } };
  } };
  const install = hostInstall((entry, key) => key !== 'vscode' ? child : entry === '/ssh' ? bad : {
    workspace: good, env: { remoteAuthority: 'wsl+Debian' } });
  const handle = install({ vscode: { env: { remoteName: 'wsl' }, workspace: {} }, root, opensshMainPath: '/ssh', wslMainPath: '/wsl' });
  t.after(() => handle.dispose());
  assert.equal(await handle.ensureCurrentRemoteWindowTunnel(), 39842);
  handle.dispose(); assert.equal(child.spawn, original);
});

test('synchronously buffered startup failure rolls back stream subscriptions and can retry', async t => {
  const root = storage(t);
  let ended = 0, subscriptions = 0, attempts = 0;
  const disposable = () => { subscriptions++; return { dispose() { subscriptions--; } }; };
  const workspace = { async getRemoteExecServer() { return { async spawn() {
    const line = attempts++ === 0 ? 'ERROR:bad remote text\n' : 'READY:39842:direct\n';
    return { stdin: { end() { ended++; } }, stdout: { onDidReceiveMessage(fn) { fn(Buffer.from(line)); return disposable(); } },
      stderr: { onDidReceiveMessage: disposable }, onExit: new Promise(() => {}) };
  } }; } };
  const manager = createRemoteTunnelManager({ root, workspace }); t.after(() => manager.dispose());
  await assert.rejects(manager.ensureTunnel('ssh-remote+host'), { code: 'remote_tunnel_bad_ready', message: 'remote_tunnel_bad_ready' });
  assert.equal(await manager.ensureTunnel('ssh-remote+host'), 39842);
  assert.equal(ended, 2);
  assert.equal(subscriptions, 0);
  assert.deepEqual(manager.status(), []);
});

test('disposal rejects an unready tunnel without accepting a late READY', async t => {
  const root = storage(t);
  let output, ended = 0, unsubscribed = 0;
  let subscribed;
  const listening = new Promise(resolve => { subscribed = resolve; });
  const workspace = { async getRemoteExecServer() { return { async spawn() { return {
    stdin: { end() { ended++; } }, stdout: { onDidReceiveMessage(fn) {
      output = fn;
      subscribed();
      return { dispose() { unsubscribed++; } };
    } }, onExit: new Promise(() => {}),
  }; } }; } };
  const manager = createRemoteTunnelManager({ root, workspace }); t.after(() => manager.dispose());
  const tunnel = manager.ensureTunnel('wsl+Debian');
  await listening;
  manager.dispose();
  output(Buffer.from('READY:39842:stdio\n'));
  await assert.rejects(tunnel, { code: 'remote_tunnel_disposed' });
  assert.equal(ended, 1);
  assert.equal(unsubscribed, 1);
  assert.deepEqual(manager.status(), []);
});
