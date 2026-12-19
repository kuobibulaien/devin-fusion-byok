'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { createRequire } = require('node:module');

function remoteError(code) { return Object.assign(new Error(code), { code }); }

function locationToAuthority(location) {
  if (location?.kind === 'ssh' && typeof location.alias === 'string' && location.alias) return 'ssh-remote+' + location.alias;
  if (location?.kind === 'wsl' && typeof location.distro === 'string' && location.distro) return 'wsl+' + location.distro;
  throw new TypeError('Unsupported remote location');
}
function injectSshRemoteForwardArgs(args, port = 39842) {
  if (!Array.isArray(args) || !args.includes('-v') || !args.includes('-T') || !args.includes('-D')) return args;
  const forward = `127.0.0.1:${port}:127.0.0.1:${port}`;
  if (args.some((arg, i) => (arg === '-R' && args[i + 1] === forward) || arg === '-R' + forward)) return args;
  const result = args.slice(); result.splice(result.indexOf('-D'), 0, '-o', 'ExitOnForwardFailure=no', '-R', forward); return result;
}
// Executed by the remote Node runtime. stdout is reserved for the handshake and binary frames.
function remoteProgram(port, rootId, strict) {
  const net = require('node:net'), http = require('node:http');
  let sequence = 0, pending = Buffer.alloc(0); const sockets = new Map();
  function frame(type, id, data = Buffer.alloc(0)) {
    const header = Buffer.alloc(9); header[0] = type; header.writeUInt32BE(id, 1); header.writeUInt32BE(data.length, 5);
    process.stdout.write(Buffer.concat([header, data]));
  }
  let started = false;
  function listen() {
    if (started) return; started = true;
    const server = net.createServer({ allowHalfOpen: true }, socket => {
      const id = ++sequence; sockets.set(id, socket); frame(1, id);
      socket.on('data', data => frame(2, id, data));
      socket.on('end', () => frame(3, id));
      socket.on('error', () => {});
      socket.on('close', () => { sockets.delete(id); frame(4, id); });
    });
    let fallback = false;
    server.on('error', error => {
      if (error.code === 'EADDRINUSE' && !strict && !fallback) { fallback = true; server.listen(0, '127.0.0.1'); return; }
      process.stdout.write('ERROR:' + (error.code === 'EADDRINUSE' ? 'port_in_use' : 'listen_failed') + '\n'); process.exitCode = 1;
    });
    server.on('listening', () => process.stdout.write(`READY:${server.address().port}:stdio\n`));
    server.listen(port, '127.0.0.1');
    process.stdin.on('data', data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 9) {
        const type = pending[0], id = pending.readUInt32BE(1), length = pending.readUInt32BE(5);
        if (length > 1024 * 1024) { process.exit(1); return; }
        if (pending.length < 9 + length) break;
        const body = pending.subarray(9, 9 + length); pending = pending.subarray(9 + length);
        const socket = sockets.get(id); if (!socket) continue;
        if (type === 2) socket.write(body); else if (type === 3) socket.end(); else if (type === 4) socket.destroy();
      }
    });
    process.stdin.on('end', () => { for (const socket of sockets.values()) socket.destroy(); server.close(); });
  }
  const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1200 }, res => {
    let body = ''; res.on('data', chunk => { body += chunk; if (body.length > 16384) req.destroy(); });
    res.on('end', () => { try { const health = JSON.parse(body); if (res.statusCode === 200 && health.service === 'devin-fusion-byok' && health.rootId === rootId) { process.stdout.write(`READY:${port}:direct\n`); return; } } catch {} listen(); });
  });
  let failed = false; req.on('timeout', () => req.destroy()); req.on('error', () => { if (!failed) { failed = true; listen(); } });
}
function createRemoteTunnelManager({ workspace, vscode, root, port = 39842, isEnabled = () => true, onLost = () => {} }) {
  const entries = new Map(); let disposed = false, lastResolvedAuthority;
  function frame(type, id, data = Buffer.alloc(0)) { const h = Buffer.alloc(9); h[0] = type; h.writeUInt32BE(id, 1); h.writeUInt32BE(data.length, 5); return Buffer.concat([h, data]); }
  function close(entry) {
    if (entry.closed) return; entry.closed = true;
    clearTimeout(entry.timer);
    if (!entry.mode) entry.reject(remoteError('remote_tunnel_disposed'));
    for (const socket of entry.sockets.values()) socket.destroy(); entry.sockets.clear();
    for (const subscription of entry.subscriptions) { try { subscription?.dispose(); } catch {} }
    try { entry.child?.stdin.end(); } catch {}
    if (entries.get(entry.authority) === entry) entries.delete(entry.authority);
    if (!disposed && entry.mode === 'stdio' && entry.authority === currentAuthority()) onLost();
  }
  async function start(entry) {
    if (typeof workspace?.getRemoteExecServer !== 'function') throw remoteError('remote_exec_unavailable');
    const identity = JSON.parse(fs.readFileSync(path.join(root, 'runtime-control.json'), 'utf8'));
    if (typeof identity.rootId !== 'string' || !identity.rootId) throw new Error('runtime_identity_unavailable');
    let server;
    try { server = await workspace.getRemoteExecServer(entry.authority, { reconnection: false, quiet: true, mayPrompt: () => false }); }
    catch { throw remoteError('remote_exec_unavailable'); }
    if (disposed || entry.closed || !isEnabled()) throw remoteError('remote_tunnel_disposed');
    if (typeof server?.spawn !== 'function') throw remoteError('remote_exec_unavailable');
    const script = `(${remoteProgram.toString()})(${JSON.stringify(port)},${JSON.stringify(identity.rootId)},${entry.strict});`;
    const shell = 'for n in "$(dirname "$VSCODE_CLI_EXE")"/bin/*/node "$HOME"/.devin-server/bin/*/node; do if [ -x "$n" ]; then exec "$n" -e "$1"; fi; done; exec node -e "$1"';
    const child = await server.spawn('sh', ['-c', shell, 'sh', script]);
    const exit = Promise.resolve(child.onExit);
    if (disposed || !isEnabled() || entry.closed) {
      void exit.catch(() => {});
      try { child.stdin.end(); } catch {}
      throw remoteError('remote_tunnel_disposed');
    }
    entry.child = child;
    subscribe(entry, child, exit);
  }
  function subscribe(entry, child, exit) {
    let input = Buffer.alloc(0), ready = false;
    const fail = code => { entry.reject(remoteError(code)); close(entry); };
    const send = (type, id, data) => { if (!entry.closed) try { child.stdin.write(frame(type, id, data)); } catch { close(entry); } };
    function track(subscription) {
      // Devin's buffered stream may dispatch synchronously during registration.
      if (entry.closed) { try { subscription?.dispose(); } catch {} }
      else entry.subscriptions.push(subscription);
    }
    const onOutput = chunk => {
      if (entry.closed) return;
      input = Buffer.concat([input, Buffer.from(chunk)]);
      if (!ready) {
        const end = input.indexOf(10); if (end < 0) { if (input.length > 1024) fail('remote_tunnel_bad_ready'); return; }
        const line = input.subarray(0, end).toString().trim(); input = input.subarray(end + 1);
        const match = /^READY:(\d+):(direct|stdio)$/.exec(line);
        if (!match || +match[1] < 1 || +match[1] > 65535 || (entry.strict && +match[1] !== port)) {
          fail(line === 'ERROR:port_in_use' ? 'port_in_use' : line === 'ERROR:listen_failed' ? 'listen_failed' : 'remote_tunnel_bad_ready'); return;
        }
        ready = true; entry.port = +match[1]; entry.mode = match[2]; clearTimeout(entry.timer);
        entry.resolve(entry.port);
        if (entry.mode === 'direct') close(entry);
      }
      if (entry.mode !== 'stdio') return;
      while (input.length >= 9) {
        const type = input[0], id = input.readUInt32BE(1), length = input.readUInt32BE(5);
        if (length > 1024 * 1024) { close(entry); return; }
        if (input.length < 9 + length) return;
        const body = input.subarray(9, 9 + length); input = input.subarray(9 + length);
        if (type === 1 && !entry.sockets.has(id)) {
          const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true }); entry.sockets.set(id, socket);
          socket.on('data', data => send(2, id, data)); socket.on('end', () => send(3, id)); socket.on('error', () => {});
          socket.on('close', () => { entry.sockets.delete(id); send(4, id); });
        } else { const socket = entry.sockets.get(id); if (!socket) continue; if (type === 2) socket.write(body); else if (type === 3) socket.end(); else if (type === 4) socket.destroy(); }
      }
    };
    void exit.then(() => fail('remote_tunnel_exited'), () => fail('remote_tunnel_exited'));
    try {
      track(child.stderr?.onDidReceiveMessage?.(() => {}));
      track(child.stdout.onDidReceiveMessage(onOutput));
    } catch { fail('remote_tunnel_stream_unavailable'); }
  }
  function ensureTunnel(authority, { strictPort = false } = {}) {
    if (disposed || !isEnabled()) return Promise.reject(new Error('remote_tunnel_disabled'));
    if (typeof authority !== 'string' || !/^(ssh-remote|wsl)\+[^\s]+$/.test(authority)) return Promise.reject(new Error('invalid_remote_authority'));
    const existing = entries.get(authority);
    if (existing) return existing.promise.then(value => { if (strictPort && value !== port) throw new Error('port_in_use'); return value; });
    const entry = { authority, strict: strictPort, sockets: new Map(), subscriptions: [], closed: false }; entries.set(authority, entry);
    // The host RPCs can stall before a child exists. Bound the whole attempt,
    // not only the first frame, and close any late child without subscribing.
    entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    const fail = error => { entry.reject(error); close(entry); };
    entry.timer = setTimeout(() => fail(remoteError('remote_tunnel_timeout')), 15000);
    entry.timer.unref?.();
    void start(entry).catch(fail);
    return entry.promise;
  }
  function currentAuthority() {
    const uris = [vscode?.workspace?.workspaceFile, ...(vscode?.workspace?.workspaceFolders || []).map(folder => folder.uri)];
    return uris.find(uri => uri?.scheme === 'vscode-remote' && uri.authority)?.authority || lastResolvedAuthority;
  }
  return {
    ensureTunnel, currentAuthority,
    recordResolvedAuthority(authority) { lastResolvedAuthority = authority; },
    resolveRemoteServerUrl: async location => 'http://127.0.0.1:' + await ensureTunnel(locationToAuthority(location)),
    ensureCurrentRemoteWindowTunnel() { const authority = currentAuthority(); if (!authority) return Promise.reject(new Error('remote_authority_unavailable')); return ensureTunnel(authority, { strictPort: true }); },
    status() { return [...entries.values()].map(({ authority, mode, port: remotePort }) => ({ authority, mode: mode || 'connecting', port: remotePort || null })); },
    dispose() { disposed = true; for (const entry of [...entries.values()]) close(entry); },
  };
}
// Match the destination passed after "--" by Devin's SSH resolver. Older
// authorities encode the destination as hex JSON, newer ones escape capitals.
function sshDestination(authority) {
  if (!authority?.startsWith('ssh-remote+')) return;
  const alias = authority.slice('ssh-remote+'.length);
  if (/^7b[0-9a-f]+7d$/i.test(alias)) {
    try {
      const { hostName, user, port } = JSON.parse(Buffer.from(alias, 'hex').toString());
      if (hostName) return (user ? user + '@' : '') + hostName + (port ? ':' + port : '');
    } catch {}
  }
  return alias.replace(/\\x([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}
function installRemoteSupport({ vscode, nativeMainPath, opensshMainPath, wslMainPath, root, port = 39842,
  isEnabled = () => true, log = () => {}, onResolved = () => {}, onLost = () => {} }) {
  function entryRequire(entry) {
    if (!entry) return null;
    // The host realpaths the parent filename for its `vscode` require hook.
    // Some bundled manifests omit the suffix even though only the .js file exists.
    return createRequire(createRequire(entry).resolve(entry));
  }
  let manager, disposed = false, activeForward;
  const forwards = new Set();
  const report = event => { try { log(event); } catch {} };
  const restores = [];
  const enabled = () => !disposed && isEnabled();
  function dispose() {
    if (disposed) return;
    disposed = true;
    manager?.dispose();
    for (const forward of forwards) forward.remove();
    while (restores.length) { try { restores.pop()(); } catch {} }
  }
  function wrap(obj, key, make) {
    const original = obj?.[key];
    if (typeof original !== 'function') throw remoteError('remote_hook_unavailable');
    const descriptor = Object.getOwnPropertyDescriptor(obj, key), wrapper = make(original);
    restores.push(() => {
      if (obj[key] !== wrapper) return;
      if (descriptor) Object.defineProperty(obj, key, descriptor);
      else delete obj[key];
    });
    obj[key] = wrapper;
    if (obj[key] !== wrapper) throw remoteError('remote_hook_unavailable');
  }
  function observeForward(child, args) {
    const end = args.indexOf('--'), p = args.indexOf('-p');
    if (end < 0 || !args[end + 1] || !child?.stderr?.on || !child.once) return;
    const destination = args[end + 1] + (p >= 0 && p < end ? ':' + args[p + 1] : '');
    const address = '127.0.0.1:' + port;
    const success = 'debug1: remote forward success for: listen ' + address + ', connect ' + address;
    const failure = success.replace('success', 'failure');
    let tail = '';
    const remove = () => {
      child.stderr.off('data', read);
      child.off('exit', remove); child.off('close', remove);
      forwards.delete(forward);
      if (activeForward === forward) {
        activeForward = undefined;
        if (enabled()) onLost();
      }
    };
    const forward = { destination, confirmed: false, remove };
    function read(chunk) {
      const lines = (tail + chunk.toString()).split(/\r?\n/);
      tail = lines.pop().slice(-256);
      if (lines.includes(failure)) { remove(); return; }
      if (!lines.includes(success)) return;
      child.stderr.off('data', read);
      tail = '';
      forward.confirmed = true;
      if (enabled() && sshDestination(manager.currentAuthority()) === destination) onResolved();
    }
    forwards.add(forward);
    child.once('exit', remove); child.once('close', remove);
    child.stderr.on('data', read);
  }
  // Installing the spawn hook must not depend on any proposed VS Code API.
  if (opensshMainPath) try {
    wrap(require('node:child_process'), 'spawn', original => function (...args) {
      const env = args[2]?.env || {}, before = args[1];
      if (enabled() && (env.SSH_ASKPASS || Object.keys(env).some(key => key.startsWith('WINDSURF_SSH_ASKPASS_')))) args[1] = injectSshRemoteForwardArgs(before, port);
      const child = Reflect.apply(original, this, args);
      if (before !== args[1]) observeForward(child, args[1]);
      return child;
    });
  } catch { report('remote-ssh-forward-unavailable'); }
  const workspaces = new Set();
  let workspace, windowAuthority;
  // The resolver proposal is optional on the UI extension's own API.
  try { windowAuthority = vscode.env?.remoteAuthority; } catch {}
  const entries = vscode.env?.remoteName === 'wsl' ? [wslMainPath, opensshMainPath] : [opensshMainPath, wslMainPath];
  for (const entry of new Set([...entries, nativeMainPath].filter(Boolean))) {
    try {
      const api = entryRequire(entry)('vscode');
      if (!api?.workspace) continue;
      workspaces.add(api.workspace);
      if (!workspace && typeof api.workspace.getRemoteExecServer === 'function') workspace = api.workspace;
      // The resolver API can identify an empty remote window before resolve().
      if (vscode.env?.remoteName && !windowAuthority) windowAuthority = api.env?.remoteAuthority;
    } catch { report('remote-api-unavailable'); }
  }
  if (!workspace) report('remote-exec-unavailable');
  manager = createRemoteTunnelManager({ workspace, vscode, root, port, isEnabled: enabled, onLost });
  if (windowAuthority) manager.recordResolvedAuthority(windowAuthority);
  for (const targetWorkspace of workspaces) try {
    wrap(targetWorkspace, 'registerRemoteAuthorityResolver', original => function (prefix, resolver, ...rest) {
      if (!disposed && ['ssh-remote', 'wsl'].includes(prefix) && typeof resolver?.resolve === 'function') {
        const proxy = Object.create(resolver), resolve = resolver.resolve;
        Object.defineProperty(proxy, 'resolve', { value: async function (authority, ...args) {
          const result = await Reflect.apply(resolve, resolver, [authority, ...args]);
          if (!disposed) {
            if (!windowAuthority && (!vscode.env?.remoteName || vscode.env.remoteName === prefix)) manager.recordResolvedAuthority(authority);
            if (enabled() && vscode.env?.remoteName === prefix) onResolved();
            else if (enabled() && workspace) void manager.ensureTunnel(authority, { strictPort: true }).catch(() => report('remote-tunnel-unavailable'));
          }
          return result;
        } });
        resolver = proxy;
      }
      return Reflect.apply(original, this, [prefix, resolver, ...rest]);
    });
  } catch { report('remote-resolver-unavailable'); }
  function confirmed(authority) {
    const destination = sshDestination(authority);
    return destination && [...forwards].find(f => f.confirmed && f.destination === destination);
  }
  async function resolveRemoteServerUrl(location) {
    if (!enabled()) throw remoteError('remote_tunnel_disabled');
    const authority = locationToAuthority(location);
    try { return await manager.resolveRemoteServerUrl(location); }
    catch (error) {
      if (!enabled()) throw error;
      if (error?.code === 'remote_tunnel_timeout' && confirmed(authority)) return 'http://127.0.0.1:' + port;
      if (error?.code !== 'remote_exec_unavailable') throw error;
      // No resolver API: leave the native handshake alone unless this exact
      // SSH destination acknowledged our forward. WSL never uses SSH.
      return confirmed(authority) ? 'http://127.0.0.1:' + port : null;
    }
  }
  async function ensureCurrentRemoteWindowTunnel() {
    const authority = manager.currentAuthority();
    if (!authority || (vscode.env?.remoteName && !authority.startsWith(vscode.env.remoteName + '+'))) throw remoteError('remote_authority_unavailable');
    try {
      const result = await manager.ensureTunnel(authority, { strictPort: true });
      activeForward = confirmed(authority);
      return result;
    } catch (error) {
      // -R is best effort (ExitOnForwardFailure=no). Never infer success from
      // an installed hook, another host's process, or a failed port check.
      if (enabled() && vscode.env?.remoteName === 'ssh-remote' && ['remote_exec_unavailable', 'remote_tunnel_timeout'].includes(error?.code)) {
        activeForward = confirmed(authority);
        if (activeForward) return port;
      }
      throw error;
    }
  }
  return { ...manager, ensureCurrentRemoteWindowTunnel, resolveRemoteServerUrl, dispose };
}
module.exports = { locationToAuthority, injectSshRemoteForwardArgs, createRemoteTunnelManager, installRemoteSupport, remoteProgram };
