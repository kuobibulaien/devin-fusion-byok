'use strict';
const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { importLegacy, readConfig, writeConfig } = require('./config.cjs');
const { buildCatalog, normalizeFusionConfig } = require('./catalog.cjs');
const { createManager } = require('./panel/model.cjs');
const { installLsInjection } = require('./runtime/ls-injection.cjs');
const { createLsBridge } = require('./runtime/bridge.cjs');
const { backendEnvironment } = require('./runtime/backend-env.cjs');
const { runtimeIdentity, controlFile, PORT, MANAGEMENT_PROTOCOL } = require('./runtime/backend.cjs');
const { readReceipt, remember, saveReceipt, valueAt, restoreObject, permitted } = require('./lifecycle/owned-settings.cjs');
const { readNativeModels } = require('./runtime/native-models.cjs');
const { installAutoContinue } = require('./runtime/auto-continue.cjs');
const { installGoalContinue } = require('./runtime/goal-continue.cjs');
const { createPickerRefresh } = require('./runtime/picker-refresh.cjs');
const { createGoalController } = require('./runtime/goal-state.cjs');
const { isHostDisabled } = require('./lifecycle/host-disabled.cjs');
const { claimRedirect, recoverRedirect } = require('./lifecycle/remote-redirect.cjs');
let stopNativeSync;
let restoreOnHostDisable;
let stopAutoContinue;
let resetAutoContinue;
let cancelAutoContinueSession;
let stopGoalContinue;
let goalController;
let connection;
let stopRemoteSupport;
let runtimeWaitAbort;
let activationGeneration = 0;
let reconcileHalted = true;
let activationDisposed = true;
function globalSetting(settings, key) {
  return typeof settings.inspect === 'function' ? settings.inspect(key)?.globalValue || {} : settings.get(key, {});
}
const RUNTIME_ERRORS = {
  port_in_use: '本地连接端口已被其他程序占用。',
  different_storage: '该端口属于另一套插件配置，未更改它的连接服务。',
  legacy_runtime: '旧版连接服务不支持安全升级，请关闭旧版服务后重试。',
  newer_runtime: '另一窗口已加载更新版插件，请重新加载当前窗口。',
  control_unavailable: '无法验证本地连接服务的归属，请重新加载窗口后重试。',
  startup_failed: '本地连接服务启动失败，请查看状态日志。',
  remote_support_unavailable: '未能确认远程窗口到本机的连接，请重新连接远程窗口。',
  remote_redirect_shared: '远程连接失败。其他窗口仍在使用共享连接地址，请重新连接当前窗口。',
  remote_restore_failed: '远程连接失败，原连接地址未能恢复。请检查 Devin 的 agentEnv 设置。',
  cancelled: '操作已取消。',
};
class RuntimeError extends Error {
  constructor(code) { super(RUNTIME_ERRORS[code]); this.code = code; }
}
function safeError(error) {
  if (error instanceof RuntimeError) return { code: error.code, message: RUNTIME_ERRORS[error.code] };
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/^获取模型失败：HTTP [1-5]\d{2}$/.test(message)) return { code: 'provider_http_error', message };
  if (['API 地址必须以 http:// 或 https:// 开头', 'API 未返回模型列表', '未找到 Devin 原生扩展'].includes(message)) return { code: 'configuration_error', message };
  return { code: 'operation_failed', message: '操作失败，请检查接口配置和连接状态。' };
}
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new RuntimeError('cancelled')); return; }
    const finish = () => { signal?.removeEventListener('abort', cancel); resolve(); };
    const timer = setTimeout(finish, ms);
    const cancel = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); reject(new RuntimeError('cancelled')); };
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
function compareVersion(left, right) {
  const a = String(left).split('.').map(Number), b = String(right).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  return 0;
}
async function ensureBackend({ root, extensionPath, signal, log = () => {}, port = PORT, onCompatibleRuntime, proxyUrl }, dependencies = {}) {
  const request = dependencies.fetch || fetch;
  const spawnRuntime = dependencies.spawn || spawn;
  const wait = dependencies.sleep || pause;
  const base = 'http://127.0.0.1:' + port;
  let started = false, startupPolls = 0, warnedBusy = false, controlFailures = 0, compatibleNotified = false;
  const timeout = ms => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  for (;;) {
    if (signal?.aborted) throw new RuntimeError('cancelled');
    // Re-read source hashes so windows running the same package version converge
    // on the files currently installed, even after a same-version reinstall.
    const expected = runtimeIdentity(root, true, backendEnvironment(process.env, proxyUrl));
    let response;
    try { response = await request(base + '/health', { signal: timeout(1000) }); } catch {}
    if (signal?.aborted) throw new RuntimeError('cancelled');
    if (!response) {
      if (!started) {
        let failed = false;
        try {
          const child = spawnRuntime(process.execPath, [path.join(extensionPath, 'src/runtime/backend.cjs'), root], {
            detached: true, stdio: 'ignore', env: backendEnvironment(process.env, proxyUrl),
          });
          child.once('error', () => { failed = true; }); child.unref();
        } catch { throw new RuntimeError('startup_failed'); }
        started = true;
        await wait(100, signal);
        if (failed) throw new RuntimeError('startup_failed');
        continue;
      }
      if (++startupPolls >= 50) throw new RuntimeError('startup_failed');
      await wait(100, signal); continue;
    }
    let health;
    try { if (!response.ok) throw new Error(); health = await response.json(); }
    catch { throw new RuntimeError('port_in_use'); }
    if (health?.service !== expected.service) throw new RuntimeError('port_in_use');
    if (health.rootId && health.rootId !== expected.rootId) throw new RuntimeError('different_storage');
    if (compareVersion(health.version, expected.version) > 0) throw new RuntimeError('newer_runtime');
    if (health.version === expected.version && health.sourceId === expected.sourceId && health.networkId === expected.networkId && health.rootId === expected.rootId && !health.draining) return health;
    if (health.managementProtocol !== MANAGEMENT_PROTOCOL || !health.instanceId || !health.rootId ||
        !Number.isSafeInteger(health.activeRequests) || health.activeRequests < 0) throw new RuntimeError('legacy_runtime');
    if (!compatibleNotified && !health.draining && !signal?.aborted &&
        (health.version !== expected.version || health.sourceId !== expected.sourceId || health.networkId !== expected.networkId)) {
      compatibleNotified = true;
      try { onCompatibleRuntime?.(health); } catch {}
    }
    if (health.activeRequests > 0 || health.draining) {
      if (!warnedBusy) { log('runtime-update-waiting', { activeRequests: health.activeRequests }); warnedBusy = true; }
      await wait(health.draining ? 100 : 1000, signal); continue;
    }
    let control;
    try { control = JSON.parse(fs.readFileSync(controlFile(root), 'utf8')); } catch {}
    if (!control || control.instanceId !== health.instanceId || control.rootId !== health.rootId ||
        control.sourceId !== health.sourceId || !/^[a-f0-9]{64}$/.test(control.token || '')) {
      if (++controlFailures > 3) throw new RuntimeError('control_unavailable');
      await wait(100, signal); continue;
    }
    controlFailures = 0;
    try {
      const stopped = await request(base + '/_runtime/shutdown', { method: 'POST',
        headers: { authorization: 'Bearer ' + control.token }, signal: timeout(2000) });
      if (stopped.status === 403) throw new RuntimeError('control_unavailable');
      if (![200, 409, 503].includes(stopped.status)) throw new RuntimeError('legacy_runtime');
      await stopped.body?.cancel();
    } catch (error) { if (error instanceof RuntimeError) throw error; }
    // A second window may have stopped the old process or started the replacement
    // concurrently. Recheck identity before attempting to launch anything.
    started = false; startupPolls = 0;
    await wait(100, signal);
  }
}

async function activate(context) {
  activationDisposed = false;
  const output = vscode.window.createOutputChannel('Devin Fusion BYOK');
  context.subscriptions.push(output);
  const log = (event, data) => output.appendLine(JSON.stringify({ time: new Date().toISOString(), event, ...(data || {}) }));
  const root = context.globalStorageUri.fsPath, configFile = path.join(root, 'config.json');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(configFile)) writeConfig(configFile, importLegacy());
  const config = () => readConfig(configFile);
  let management, manager, nativePicker;
  let autoContinue, goalContinue;
  const nativeMain = (() => {
    try {
      const native = vscode.extensions.getExtension('codeium.windsurf');
      return native?.extensionPath && native.packageJSON?.main
        ? path.resolve(native.extensionPath, native.packageJSON.main) : null;
    } catch { return null; }
  })();
  const opensshMain = (() => {
    try {
      const ext = vscode.extensions.getExtension('codeium.windsurf-remote-openssh');
      if (ext?.extensionPath && ext.packageJSON?.main) return path.resolve(ext.extensionPath, ext.packageJSON.main);
      const fallback = vscode.env?.appRoot && path.join(vscode.env.appRoot, 'extensions/windsurf-remote-openssh/dist/extension.js');
      return fallback && fs.existsSync(fallback) ? fallback : null;
    } catch { return null; }
  })();
  const wslMain = (() => {
    try {
      const ext = vscode.extensions.getExtension('codeium.windsurf-remote-wsl');
      if (ext?.extensionPath && ext.packageJSON?.main) return path.resolve(ext.extensionPath, ext.packageJSON.main);
      const fallback = vscode.env?.appRoot && path.join(vscode.env.appRoot, 'extensions/windsurf-remote-wsl/dist/extension.js');
      return fallback && fs.existsSync(fallback) ? fallback : null;
    } catch { return null; }
  })();
  let remoteSupport, acpInjection, remoteInstall, remoteGeneration = 0, remoteState, releaseRedirect;
  const remoteWindow = !nativeMain && !!vscode.env?.remoteName;
  const serverUrl = 'http://127.0.0.1:' + PORT;
  const startRemoteSupport = () => {
    if (remoteInstall) return remoteInstall;
    remoteInstall = (async () => {
      const generation = remoteGeneration;
      if (!remoteSupport && (opensshMain || wslMain || nativeMain)) {
        try { remoteSupport = require('./runtime/remote-tunnel.cjs').installRemoteSupport({ vscode, nativeMainPath: nativeMain,
          opensshMainPath: opensshMain, wslMainPath: wslMain, root, isEnabled: () => !activationDisposed && config().enabled !== false, log,
          onResolved: () => { if (remoteWindow && generation === remoteGeneration) void run(ensureEnabled)(); },
          onLost: () => { if (remoteWindow) void run(() => queueRemoteLoss(generation))(); } }); }
        catch (error) {
          const codes = ['remote_entry_unavailable', 'remote_api_unavailable', 'remote_ssh_hook_unavailable', 'remote_resolver_hook_unavailable'];
          log('remote-support-unavailable', { code: codes.includes(error?.code) ? error.code : 'remote_api_unavailable' });
        }
      }
      if (nativeMain && !acpInjection) {
        try {
          const installed = await require('./runtime/acp-injection.cjs').installAcpInjection({ nativeMainPath: nativeMain,
            apiServerUrl: serverUrl, resolveRemoteServerUrl: remoteSupport?.resolveRemoteServerUrl, log });
          if (generation !== remoteGeneration || activationDisposed || config().enabled === false) installed.dispose(); else acpInjection = installed;
        }
        catch { log('acp-injection-unavailable'); }
      }
    })().finally(() => { remoteInstall = undefined; });
    return remoteInstall;
  };
  stopRemoteSupport = () => {
    remoteGeneration++; remoteState = undefined;
    releaseRedirect?.(); releaseRedirect = undefined;
    acpInjection?.dispose(); acpInjection = undefined; remoteSupport?.dispose(); remoteSupport = undefined;
  };
  if (config().enabled !== false) void startRemoteSupport();
  if (nativeMain) {
    try {
      nativePicker = require('./runtime/native-picker.cjs').installNativePicker({ nativeMainPath: nativeMain,
        isEnabled: () => !activationDisposed && config().enabled !== false,
        onChange: () => { try { void management?.publishPicker()?.catch(() => {}); } catch {} } });
      context.subscriptions.push(nativePicker);
    } catch { log('native-picker-unavailable'); }
  }
  try {
    if (nativeMain) {
      // Goal mode is opt-in: /goal is neither advertised nor intercepted until the user turns it on.
      goalContinue = installGoalContinue({
        nativeMainPath: nativeMain,
        isEnabled: () => !activationDisposed && config().enabled !== false && config().goalEnabled === true
      });
      autoContinue = installAutoContinue({
        nativeMainPath: nativeMain,
        isEnabled: () => config().enabled !== false && (config().autoContinueOnProviderError === true || config().autoContinueUntilPlanComplete === true),
        getOptions: () => ({
          onProviderError: config().autoContinueOnProviderError === true,
          untilPlanComplete: config().autoContinueUntilPlanComplete === true
        }),
        isSessionSuppressed: sessionId => goalController ? goalController.ownsSession(sessionId) : false,
        log
      });
    } else {
      log('auto-continue-unavailable');
    }
  } catch {
    log('auto-continue-unavailable');
  }
  if (goalContinue) {
    try {
      goalController = createGoalController({
        root,
        transport: {
          dispatch: request => goalContinue.dispatch(request),
          cancel: sessionId => goalContinue.cancel(sessionId),
          sessions: () => goalContinue.sessions(),
          sessionStatus: sessionId => goalContinue.sessionStatus(sessionId),
          setListener: listener => goalContinue.setListener(listener),
          setCommandHandler: handler => goalContinue.setCommandHandler(handler),
          setGoalOwned: (sessionId, owned) => {
            if (owned) cancelAutoContinueSession?.(sessionId);
            return goalContinue.setGoalOwned(sessionId, owned);
          }
        },
        isEnabled: () => !activationDisposed && config().enabled !== false && config().goalEnabled === true,
        isTrusted: () => vscode.workspace.isTrusted !== false,
        reportCliPath: path.join(context.extensionPath, 'src/runtime/goal-report.cjs'),
        log
      });
    } catch { goalController = undefined; log('goal-controller-unavailable'); }
  }
  stopAutoContinue = () => { autoContinue?.dispose(); autoContinue = undefined; };
  resetAutoContinue = () => { autoContinue?.reset(); };
  cancelAutoContinueSession = sessionId => autoContinue?.cancelSession?.(sessionId);
  stopGoalContinue = () => {
    try { goalController?.dispose(); } catch {}
    goalController = undefined;
    try { goalContinue?.dispose(); } catch {}
    goalContinue = undefined;
  };
  const catalog = () => { const current = config(); return buildCatalog(current.enabled === false ? { ...current, providers: [] } : current, [...nativeModels.values()]); };
  const nativeModels = new Map(), localNativeModels = new Map();
  let nativeCatalogStatus = 'loading', syncPending, syncAbort, syncTimer;
  const refreshNativeModels = () => {
    if (activationDisposed || config().enabled === false) return Promise.resolve();
    if (syncPending) return syncPending;
    const generation = activationGeneration;
    const abort = new AbortController(); syncAbort = abort;
    syncPending = (async () => {
      let result;
      try { result = await readNativeModels({ root, signal: abort.signal }); }
      catch { result = { status: 'unavailable', models: [] }; }
      if (abort.signal.aborted || generation !== activationGeneration || activationDisposed || config().enabled === false) return;
      nativeCatalogStatus = result.status;
      nativeModels.clear();
      for (const entry of localNativeModels.values()) nativeModels.set(entry.uid, entry);
      for (const entry of result.models) nativeModels.set(entry.uid, entry);
      try { await management?.publish(); } catch {}
    })().finally(() => { if (syncAbort === abort) { syncAbort = undefined; syncPending = undefined; } });
    return syncPending;
  };
  const startNativeSync = () => {
    stopNativeSync?.();
    stopNativeSync = () => { clearInterval(syncTimer); syncAbort?.abort(); syncAbort = undefined; syncPending = undefined; };
    syncTimer = setInterval(() => { void refreshNativeModels(); }, 3000); syncTimer.unref?.();
    void refreshNativeModels();
  };
  const observeNativeModels = entries => {
    if (!Array.isArray(entries)) return;
    let changed = false;
    for (const entry of entries) {
      if (!entry || typeof entry.uid !== 'string' || !entry.uid) continue;
      const dimension = entry.sidekickDimension;
      const next = { uid: entry.uid, label: typeof entry.label === 'string' ? entry.label : '', disabled: entry.disabled === true,
        isModelRouter: entry.isModelRouter === true,
        harnessUids: Array.isArray(entry.harnessUids) ? entry.harnessUids.filter(value => typeof value === 'string') : [],
        ...(dimension && typeof dimension === 'object'
          ? { sidekickDimension: { order: dimension.order, name: dimension.name, fastModeOrder: dimension.fastModeOrder } } : {}),
        ...(Array.isArray(entry.fusionMetadata) ? { fusionMetadata: entry.fusionMetadata } : {}),
        ...(entry.maxTokens ? { maxTokens: entry.maxTokens } : {}),
        ...(entry.maxOutputTokens ? { maxOutputTokens: entry.maxOutputTokens } : {}),
        ...(entry.supportsImages ? { supportsImages: true } : {}) };
      const previous = nativeModels.get(next.uid);
      if (!previous || previous.label !== next.label || previous.disabled !== next.disabled ||
        previous.isModelRouter !== next.isModelRouter || JSON.stringify(previous.harnessUids) !== JSON.stringify(next.harnessUids) ||
        JSON.stringify(previous.sidekickDimension) !== JSON.stringify(next.sidekickDimension) ||
        JSON.stringify(previous.fusionMetadata) !== JSON.stringify(next.fusionMetadata) ||
        previous.maxTokens !== next.maxTokens || previous.maxOutputTokens !== next.maxOutputTokens ||
        previous.supportsImages !== next.supportsImages) {
        localNativeModels.set(next.uid, next); nativeModels.set(next.uid, next); changed = true;
      }
    }
    if (changed && !activationDisposed) try { void management?.publish()?.catch(() => {}); } catch {}
  };
  let hostCatalog;
  if (nativeMain || vscode.env?.remoteName) try {
    hostCatalog = require('./runtime/host-catalog.cjs').installHostCatalog({ nativeMainPath: nativeMain,
      vscode, stateDbPath: path.join(path.dirname(root), 'state.vscdb'),
      getCatalog: catalog, onNativeModels: observeNativeModels,
      isEnabled: () => !activationDisposed && config().enabled !== false,
      executeCommand: command => vscode.commands.executeCommand(command), log });
    if (hostCatalog) context.subscriptions.push(hostCatalog);
  } catch { log('host-catalog-unavailable'); }
  let enableQueue = Promise.resolve();
  // Serialize a lost transport with pending activation writes. Only a new
  // resolver event or an explicit enable should start another connection.
  function queueRemoteLoss(generation) {
    const operation = enableQueue.then(() => {
      if (activationDisposed || generation !== remoteGeneration || config().enabled === false || !connection) return;
      connection.dispose(); connection = undefined;
      stopNativeSync?.(); stopNativeSync = undefined; reconcileHalted = true;
      releaseRedirect?.(); releaseRedirect = undefined;
      return remoteFailure();
    });
    enableQueue = operation.catch(() => {});
    return operation;
  }
  async function remoteFailure(error) {
    remoteState = 'unavailable';
    const generation = remoteGeneration;
    let result;
    try {
      result = await recoverRedirect({ context, settings: vscode.workspace.getConfiguration('devin.acp'),
        target: vscode.ConfigurationTarget.Global, url: serverUrl });
    } catch {
      log('remote-redirect-restore-failed');
      throw new RuntimeError('remote_restore_failed');
    }
    if (generation !== remoteGeneration || activationDisposed) return;
    log('remote-tunnel-unavailable', { redirect: result });
    if (error instanceof RuntimeError && error.code !== 'remote_support_unavailable') throw error;
    throw new RuntimeError(result === 'shared' ? 'remote_redirect_shared' : 'remote_support_unavailable');
  }
  const ensureEnabled = () => {
    const operation = enableQueue.then(async () => {
      if (activationDisposed || config().enabled === false || connection) return;
      try { await enable(); }
      finally {
        if (!connection) {
          releaseRedirect?.(); releaseRedirect = undefined;
          if (remoteState === 'connecting') remoteState = 'unavailable';
        }
      }
    });
    enableQueue = operation.catch(() => {});
    return operation;
  };
  async function enable() {
    await startRemoteSupport();
    if (activationDisposed || config().enabled === false) return;
    const generation = ++activationGeneration;
    runtimeWaitAbort?.abort();
    const waiting = new AbortController(); runtimeWaitAbort = waiting;
    let compatible;
    const compatibleReady = new Promise(resolve => { compatible = resolve; });
    const upgrade = ensureBackend({ root, extensionPath: context.extensionPath, signal: waiting.signal, log,
      proxyUrl: vscode.workspace.getConfiguration('http').get('proxy', ''),
      onCompatibleRuntime: health => {
        if (waiting.signal.aborted) return;
        log('runtime-update-pending', { version: health.version });
        compatible(health);
      } });
    void upgrade.finally(() => { if (runtimeWaitAbort === waiting) runtimeWaitAbort = undefined; })
      .catch(error => { const code = safeError(error).code; if (code !== 'cancelled') log('runtime-upgrade-error', { code }); });
    const cancelled = () => generation !== activationGeneration || activationDisposed || config().enabled === false;
    if (remoteWindow) remoteState = 'connecting';
    try {
      await Promise.race([upgrade, compatibleReady]);
      if (cancelled()) return;
      if (remoteWindow && await remoteSupport?.ensureCurrentRemoteWindowTunnel() !== PORT) throw new RuntimeError('remote_support_unavailable');
    } catch (error) {
      if (cancelled()) return;
      if (!remoteWindow) throw error;
      return remoteFailure(error);
    }
    if (cancelled()) return;
    releaseRedirect ??= claimRedirect(root);
    reconcileHalted = false;
    const settings = vscode.workspace.getConfiguration('devin.acp');
    const existing = globalSetting(settings, 'agentEnv');
    const previous = { ...(existing['devin-cli'] || {}) };
    const desired = { WINDSURF_API_SERVER_URL: serverUrl };
    const saved = { ...context.globalState.get('savedEnv', {}) }, managed = context.globalState.get('managedEnv', {});
    const receipt = readReceipt(root, context.extensionPath);
    // Migrate this extension's experimental proxy settings without changing any
    // values the user subsequently edited.
    for (const [key, value] of Object.entries(managed)) if (!(key in desired) && previous[key] === value) {
      if (saved[key] == null) delete previous[key]; else previous[key] = saved[key];
    }
    for (const key of Object.keys(desired)) if (!(key in saved)) saved[key] = previous[key] ?? null;
    for (const [key, value] of Object.entries(desired)) {
      const current = valueAt({ 'devin.acp.agentEnv': existing }, ['devin.acp.agentEnv', 'devin-cli', key]);
      const legacy = managed[key] === current.value && Object.hasOwn(saved, key)
        ? saved[key] == null ? { exists: false } : { exists: true, value: saved[key] } : undefined;
      remember(receipt, ['devin.acp.agentEnv', 'devin-cli', key], current, value, legacy);
    }
    // Commit recovery information before changing the user's settings.
    saveReceipt(receipt);
    await context.globalState.update('savedEnv', saved);
    await context.globalState.update('managedEnv', desired);
    const current = config();
    if (current.inferenceServerUrl !== desired.WINDSURF_API_SERVER_URL) { current.inferenceServerUrl = desired.WINDSURF_API_SERVER_URL; writeConfig(configFile, current); }
    if (Object.keys(managed).some(k => !(k in desired)) || Object.entries(desired).some(([k, v]) => previous[k] !== v)) await settings.update('agentEnv', { ...existing, 'devin-cli': { ...previous, ...desired } }, vscode.ConfigurationTarget.Global);
    if (generation !== activationGeneration || config().enabled === false) return;
    await reconcilePreference();
    if (generation !== activationGeneration || config().enabled === false) return;
    if (remoteWindow) {
      remoteState = 'ready';
      connection = { get status() { return { state: remoteState, tunnels: remoteSupport?.status() || [] }; }, dispose() { remoteState = 'disposed'; } };
      startNativeSync();
      void hostCatalog?.refresh();
      log('activated-remote');
      return;
    }
    const native = vscode.extensions.getExtension('codeium.windsurf');
    if (!native) throw new Error('未找到 Devin 原生扩展');
    const injected = await installLsInjection({ nativeMainPath: path.resolve(native.extensionPath, native.packageJSON.main),
      createBridge: port => createLsBridge(port, { getCatalog: catalog, log, onNativeModels: observeNativeModels }), log });
    if (generation !== activationGeneration || config().enabled === false || activationDisposed) {
      try { await injected?.dispose(); } catch {}
      return;
    }
    if (!injected && !hostCatalog) throw new Error('Native model catalog API is unavailable');
    connection = injected || { status: Object.freeze({ state: 'host-catalog' }), dispose: async () => {} };
    startNativeSync();
    void hostCatalog?.refresh();
    log('activated', { nativeVersion: native.packageJSON.version, storage: root });
  }
  const run = fn => async () => { try { await fn(); } catch (error) {
    const safe = safeError(error);
    if (safe.code === 'cancelled') return;
    log('error', { code: safe.code }); vscode.window.showErrorMessage('Fusion BYOK：' + safe.message);
  } };
  const refresh = async () => {
    management.open();
    vscode.window.showInformationMessage('请选择供应商，点击“选择模型导入”，勾选后确认导入。');
  };
  context.subscriptions.push(vscode.commands.registerCommand('devinFusionByok.refreshModels', run(refresh)));
  context.subscriptions.push(vscode.commands.registerCommand('devinFusionByok.configure', run(async () => management.open())));
  context.subscriptions.push(vscode.commands.registerCommand('devinFusionByok.openPanel', run(async () => management.open())));
  require('./fast-context/config-ui.cjs').registerFastContext({ vscode, context });
  const saveFusionChoice = async uid => {
    const settings = vscode.workspace.getConfiguration('devin.acp'); const preferences = globalSetting(settings, 'agentPreferences');
    const receipt = readReceipt(root, context.extensionPath), keys = ['devin.acp.agentPreferences', 'devin-cli', 'model'];
    remember(receipt, keys, valueAt({ 'devin.acp.agentPreferences': preferences }, keys), uid);
    saveReceipt(receipt);
    await settings.update('agentPreferences', { ...preferences, 'devin-cli': { ...(preferences['devin-cli'] || {}), model: uid } }, vscode.ConfigurationTarget.Global);
    const current = normalizeFusionConfig(config(), [...nativeModels.values()]);
    if (/^fusion-dfbyok-/.test(uid)) { current.defaultFusionUid = uid; writeConfig(configFile, current); }
    await management?.publish();
  };
  const rememberedFusion = () => {
    const currentCatalog = catalog(), uid = currentCatalog.defaultFusionUid || config().defaultFusionUid;
    return typeof uid === 'string' && Object.hasOwn(currentCatalog.fusions, uid) ? uid : '';
  };
  let reconcileQueue = Promise.resolve();
  const reconcilePreference = () => {
    const operation = reconcileQueue.then(async () => {
      if (reconcileHalted || config().enabled === false) return;
      const current = globalSetting(vscode.workspace.getConfiguration('devin.acp'), 'agentPreferences')['devin-cli']?.model;
      const migration = catalog();
      if (migration.migratedFrom === current && migration.defaultFusionUid) {
        await saveFusionChoice(migration.defaultFusionUid);
        return;
      }
      if (typeof current === 'string' && /^fusion-dfbyok-/.test(current)) {
        if (!Object.hasOwn(catalog().fusions, current)) return;
        if (rememberedFusion() !== current) {
          const next = config();
          next.defaultFusionUid = current;
          writeConfig(configFile, next);
        }
        return;
      }
      if (typeof current === 'string' && current && !current.startsWith('fusion-')) return;
      const remembered = rememberedFusion();
      if (remembered) await saveFusionChoice(remembered);
    }).catch(() => log('preference-reconcile-error'));
    reconcileQueue = operation;
    return operation;
  };
  context.subscriptions.push(vscode.commands.registerCommand('devinFusionByok.selectFusion', run(async () => {
    const choices = Object.entries(catalog().fusions).map(([uid, item]) => ({ label: item.label || uid, uid }));
    if (!choices.length) { management?.open(); vscode.window.showInformationMessage('请先在控制面板新建并命名 Fusion 预设。'); return; }
    const choice = await vscode.window.showQuickPick(choices, { title: '选择 Fusion 预设', matchOnDescription: true }); if (!choice) return;
    await saveFusionChoice(choice.uid);
    vscode.window.showInformationMessage('Fusion 模型已保存，请新建 Devin Local 会话。');
  })));
  const status = () => connection?.status || (remoteState && { state: remoteState, tunnels: [] });
  context.subscriptions.push(vscode.commands.registerCommand('devinFusionByok.status', () => { log('status', { runtime: status(), models: config().providers.map(p => ({ name: p.name, models: p.models.length })) }); output.show(true); }));
  // Restores only the settings values this extension wrote and the user has not
  // changed since, using the receipt. Does not touch the plugin's own enabled flag.
  const restoreOwnedSettings = async () => {
    const settings = vscode.workspace.getConfiguration('devin.acp');
    const snapshot = { 'devin.acp.agentEnv': globalSetting(settings, 'agentEnv'), 'devin.acp.agentPreferences': globalSetting(settings, 'agentPreferences') };
    const receipt = readReceipt(root, context.extensionPath);
    const managed = context.globalState.get('managedEnv', {}), saved = context.globalState.get('savedEnv', {});
    // Older releases kept the backup in globalState only. Migrate only values
    // with an actual saved original; an unknown original is never guessed.
    for (const [key, value] of Object.entries(managed)) {
      const keys = ['devin.acp.agentEnv', 'devin-cli', key];
      if (permitted(keys) && Object.hasOwn(saved, key) && !receipt.changes.some(change => JSON.stringify(change.path) === JSON.stringify(keys))) {
        remember(receipt, keys, valueAt(snapshot, keys), value, saved[key] == null ? { exists: false } : { exists: true, value: saved[key] });
      }
    }
    saveReceipt(receipt);
    const restored = restoreObject(snapshot, receipt.changes);
    for (const key of ['agentEnv', 'agentPreferences']) if (JSON.stringify(snapshot['devin.acp.' + key]) !== JSON.stringify(restored.value['devin.acp.' + key])) {
      await settings.update(key, restored.value['devin.acp.' + key], vscode.ConfigurationTarget.Global);
    }
    receipt.changes = []; saveReceipt(receipt);
    await context.globalState.update('savedEnv', undefined);
    await context.globalState.update('managedEnv', undefined);
  };
  const disable = async () => {
    try { goalController?.suspend({ reason: 'disabled' }); } catch { log('goal-suspend-failed'); }
    const current = config(); current.enabled = false; writeConfig(configFile, current);
    await teardown();
    await restoreOwnedSettings();
    await hostCatalog?.refresh();
    vscode.window.showInformationMessage('Fusion BYOK 已停用，原生连接已恢复。');
  };
  // Disabling in the extension manager restarts the extension host and never runs
  // the disable command; without this the native CLI keeps pointing at a runtime
  // that no longer starts. A plain reload or quit keeps the shared settings.
  restoreOnHostDisable = async () => {
    if (!isHostDisabled({ storageRoot: root })) return;
    await restoreOwnedSettings();
    log('host-disabled-settings-restored');
  };
  context.subscriptions.push(vscode.commands.registerCommand('devinFusionByok.disable', run(disable)));
  const reconcileSelection = async () => {
    const settings = vscode.workspace.getConfiguration('devin.acp');
    const preferences = globalSetting(settings, 'agentPreferences'), current = preferences['devin-cli']?.model;
    if (!/^(?:fusion-)?dfbyok-/.test(current || '') || catalog().models.some(model => model.uid === current)) return;
    const receipt = readReceipt(root, context.extensionPath);
    const changes = receipt.changes.filter(change => change.path[0] === 'devin.acp.agentPreferences');
    const restored = restoreObject({ 'devin.acp.agentPreferences': preferences }, changes).value['devin.acp.agentPreferences'];
    if (/^(?:fusion-)?dfbyok-/.test(restored['devin-cli']?.model || '')) delete restored['devin-cli'].model;
    await settings.update('agentPreferences', restored, vscode.ConfigurationTarget.Global);
  };
  const statusBar = vscode.window.createStatusBarItem?.(vscode.StatusBarAlignment?.Right ?? 2, 20);
  if (statusBar) {
    statusBar.text = 'Fusion BYOK'; statusBar.tooltip = '管理供应商、模型列表与 Fusion 组合';
    statusBar.command = 'devinFusionByok.openPanel'; statusBar.show(); context.subscriptions.push(statusBar);
  }
  const pickerRefresh = createPickerRefresh({ log,
    executeCommand: command => vscode.commands.executeCommand(command),
    readModels: () => catalog().models });
  pickerRefresh.prime();
  context.subscriptions.push(pickerRefresh);
  manager = createManager({ read: config, write: current => writeConfig(configFile, current), nativePicker,
    nativeModels: () => [...nativeModels.values()], refreshNativeModels, nativeCatalogStatus: () => nativeCatalogStatus,
    autoContinueStatus: () => autoContinue ? (autoContinue.status().connections > 0 ? 'attached' : 'waiting') : 'unavailable',
    selectedFusion: () => {
      const current = globalSetting(vscode.workspace.getConfiguration('devin.acp'), 'agentPreferences')['devin-cli']?.model;
      if (typeof current === 'string' && current.startsWith('fusion-')) return current;
      return rememberedFusion() || current || '';
    },
    selectFusion: saveFusionChoice,
    afterChange: async type => {
      if (type === 'setEnabled' && config().enabled === false) await disable();
      else if (type === 'setGoalEnabled') {
        if (config().goalEnabled !== true) { try { goalController?.suspend({ reason: 'disabled' }); } catch { log('goal-suspend-failed'); } }
      } else if (type === 'setAutoContinue' || type === 'setAutoContinueUntilPlanComplete') resetAutoContinue?.();
      else if (config().enabled !== false) { await ensureEnabled(); await reconcileSelection(); }
      if ((type === 'setHomeModels' || type === 'resetHomeModels') && !hostCatalog) nativePicker?.markReloadNeeded();
      else pickerRefresh.changed();
      await hostCatalog?.refresh();
    } });
  const updater = require('./update.cjs').createUpdateHost({ vscode, context,
    onChange: () => management?.publishUpdates?.() });
  management = require('./panel/controller.cjs').createPanelController({ vscode, context, manager, safeError, updater,
    fastContext: require('./fast-context/config-ui.cjs').createFastContextHost({ vscode, context }),
    restartApp: () => require('./runtime/app-restart.cjs').restartApp({ vscode, spawn }),
    readMonitor: () => require('./runtime/monitor-client.cjs').readMonitor({ root }) });
  let contextObserver;
  try {
    const native = vscode.extensions.getExtension('codeium.windsurf');
    if (native?.extensionPath && native.packageJSON?.main) {
      contextObserver = require('./runtime/context-observer.cjs').installContextObserver({
        nativeMainPath: path.resolve(native.extensionPath, native.packageJSON.main), isEnabled: () => !activationDisposed && config().enabled !== false });
      context.subscriptions.push(contextObserver);
    }
    require('./panel/context-view.cjs').createContextUi({ vscode, context,
      snapshot: () => contextObserver?.snapshot() || [], catalog,
      readStatus: () => contextObserver?.status() || null,
      isEnabled: () => !activationDisposed && config().enabled !== false,
      readMonitor: () => require('./runtime/monitor-client.cjs').readMonitor({ root }) });
  } catch { log('context-observer-unavailable'); }
  context.subscriptions.push(require('./runtime/context-diagnostics.cjs').createContextDiagnostics({
    root, version: require('../package.json').version,
    readStatus: () => contextObserver?.status(), snapshot: () => contextObserver?.snapshot() || []
  }));
  try {
    require('./panel/goal-view.cjs').createGoalUi({ vscode, context,
      controller: {
        snapshot: () => goalController ? goalController.snapshot() : {
          enabled: config().enabled !== false, trusted: vscode.workspace.isTrusted !== false,
          storeError: 'goal-controller-unavailable', corruptGoals: 0, sessions: [], goals: []
        },
        start: payload => goalController.start(payload),
        pause: payload => goalController.pause(payload),
        resume: payload => goalController.resume(payload),
        accept: payload => goalController.accept(payload),
        archive: payload => goalController.archive(payload)
      },
      isEnabled: () => !activationDisposed && config().enabled !== false,
      isTrusted: () => vscode.workspace.isTrusted !== false,
      safeError });
  } catch { log('goal-ui-unavailable'); }
  let lastAutoError = config().autoContinueOnProviderError === true;
  let lastAutoPlan = config().autoContinueUntilPlanComplete === true;
  const onConfigChanged = () => {
    try {
      const currentConfig = config();
      const currentAutoError = currentConfig.autoContinueOnProviderError === true;
      const currentAutoPlan = currentConfig.autoContinueUntilPlanComplete === true;
      if (currentAutoError !== lastAutoError || currentAutoPlan !== lastAutoPlan) {
        lastAutoError = currentAutoError;
        lastAutoPlan = currentAutoPlan;
        resetAutoContinue?.();
      }
      if (currentConfig.enabled === false) void teardown().catch(() => log('disable-cleanup-error'));
      else {
        void ensureEnabled().catch(error => { const safe = safeError(error); if (safe.code !== 'cancelled') log('error', { code: safe.code }); });
        void reconcilePreference();
      }
      void management.publish()?.catch(() => {});
    }
    catch { log('configuration-read-error'); }
  };
  fs.watchFile(configFile, { interval: 500, persistent: false }, onConfigChanged);
  context.subscriptions.push({ dispose: () => fs.unwatchFile(configFile, onConfigChanged) });
  const preferenceSubscription = vscode.workspace.onDidChangeConfiguration?.(event => {
    if (typeof event?.affectsConfiguration === 'function' && !event.affectsConfiguration('devin.acp.agentPreferences')) return;
    return reconcilePreference();
  });
  if (preferenceSubscription) context.subscriptions.push(preferenceSubscription);
  if (config().enabled !== false) {
    // getRemoteExecServer may await activation of all remote resolvers, including us.
    if (remoteWindow) void run(ensureEnabled)();
    else await run(ensureEnabled)();
  }
  return { status, autoContinue: () => autoContinue?.status() };
}
async function teardown() {
  try { goalController?.suspend({ reason: 'disabled' }); } catch {}
  resetAutoContinue?.();
  stopNativeSync?.(); stopNativeSync = undefined;
  activationGeneration++; runtimeWaitAbort?.abort(); reconcileHalted = true;
  if (connection) { const current = connection; connection = undefined; await current.dispose(); }
  stopRemoteSupport?.();
}
async function deactivate() {
  activationDisposed = true;
  stopAutoContinue?.(); stopAutoContinue = undefined;
  stopGoalContinue?.(); stopGoalContinue = undefined;
  await teardown();
  const restore = restoreOnHostDisable; restoreOnHostDisable = undefined;
  try { await restore?.(); } catch {}
}
module.exports = { activate, deactivate, ensureBackend, safeError };
