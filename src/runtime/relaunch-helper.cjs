'use strict';
const { spawn: spawnProcess } = require('node:child_process');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

async function relaunch({ pid, exe, spawn = spawnProcess, isAlive = processAlive, sleep = delay,
  env = process.env, waitSeconds = 90 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof exe !== 'string' || !path.isAbsolute(exe)) return false;
  for (let i = 0; isAlive(pid); i++) {
    if (i >= waitSeconds * 2) return false;
    await sleep(500);
  }
  await sleep(1000);
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:ELECTRON_|VSCODE_)/i.test(key)));
  const child = spawn(exe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(exe), env: clean });
  child.on?.('error', () => {});
  if (child.pid === undefined) return false;
  child.unref();
  return true;
}

if (require.main === module) {
  relaunch({ pid: Number(process.argv[2]), exe: process.argv[3] })
    .then(ok => { if (!ok) process.exitCode = 1; })
    .catch(() => { process.exitCode = 1; });
}

module.exports = { relaunch };
