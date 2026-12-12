// Standalone startup diagnosis, deliberately separate from acceptance memory sampling.
// Browser CDP only until collection ends: no page attachment, emulation or input.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { connectRaw } from './cdp-raw.mjs';

const configFile = process.argv[2];
if (!configFile) throw new Error('Usage: process-diagnostic.mjs CONFIG');
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const profile = path.resolve(config.profileRoot);
const dataDir = path.join(profile, 'appdata', 'PebbleNote');
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, '')).toLowerCase();
if (!config.rawCdpOnly || !path.isAbsolute(config.exe) || normalize(config.dataDir) !== normalize(dataDir)) throw new Error('Explicit isolated raw-only config required');
if (fs.readFileSync(path.join(profile, '.pebblenote-validation'), 'utf8') !== 'PebbleNote native validation\n') throw new Error('Missing exact profile marker');
if (fs.existsSync(path.join(profile, 'instance.json')) || fs.existsSync(path.join(profile, 'process-diagnostic.jsonl'))) throw new Error('Fresh diagnostic profile required');
const exeSha256 = crypto.createHash('sha256').update(fs.readFileSync(config.exe)).digest('hex');
if (exeSha256 !== config.expectedExeSha256) throw new Error('Pinned executable hash changed');
const endpoint = `http://127.0.0.1:${config.cdpPort}`;
try {
  const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(500) });
  if (response.ok) throw new Error('CDP port occupied');
} catch (error) { if (error.message === 'CDP port occupied') throw error; }

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rawPath = path.join(profile, 'process-diagnostic.jsonl');
const raw = fs.openSync(rawPath, 'wx');
const events = [];
const record = (type, details) => {
  const event = { type, epochMs: Date.now(), ...details };
  events.push(event);
  fs.writeSync(raw, JSON.stringify(event) + '\n');
};

async function connectBrowser(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.id) {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id); clearTimeout(item.timer);
      if (message.error) item.reject(new Error(JSON.stringify(message.error)));
      else item.resolve(message.result ?? {});
    } else if (message.method) record(message.method, { params: message.params });
  });
  socket.addEventListener('close', () => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Browser CDP disconnected')); }
    pending.clear();
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('Browser CDP open timeout')); }, 5000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Browser CDP connection failed')); }, { once: true });
  });
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 5000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    disconnect() { socket.close(); },
  };
}

const log = fs.openSync(path.join(profile, 'process.log'), 'ax');
const launchEpochMs = Date.now();
const child = spawn(config.exe, [], { windowsHide: true, stdio: ['ignore', log, log], env: {
  ...process.env, ...config.env, APPDATA: path.join(profile, 'appdata'),
  WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview'), PEBBLENOTE_VALIDATION_ROOT: profile,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${config.cdpPort}`,
} });
fs.closeSync(log);
let spawnError;
child.once('error', (error) => { spawnError = error; });
record('owned_process_spawn', { pid: child.pid, launchEpochMs, exeSha256, profileRoot: profile });
fs.writeFileSync(path.join(profile, 'diagnostic-owner.json'), JSON.stringify({ pid: child.pid, exe: config.exe, exeSha256, profileRoot: profile, launchEpochMs }, null, 2));
let browser, pages, status, failure, quitError, exited = false;
let browserVersion;
let processInfoSupported = null;
try {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (spawnError) throw spawnError;
    try {
      browserVersion = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(500) }).then((r) => r.json());
      if (browserVersion.webSocketDebuggerUrl) { browser = await connectBrowser(browserVersion.webSocketDebuggerUrl); break; }
    } catch { /* Only this newly spawned, pinned profile can occupy the reserved port. */ }
    await pause(100);
  }
  if (!browser) throw new Error('Owned browser endpoint did not become ready');
  record('browser_connected', { version: browserVersion, afterLaunchMs: Date.now() - launchEpochMs });
  await browser.send('Target.setDiscoverTargets', { discover: true });
  const until = launchEpochMs + 20_000;
  while (Date.now() < until) {
    const requestStartedEpochMs = Date.now();
    if (processInfoSupported !== false) {
      try {
        const result = await browser.send('SystemInfo.getProcessInfo');
        processInfoSupported = true;
        record('process_info', { requestStartedEpochMs, result });
      } catch (error) {
        processInfoSupported = false;
        record('process_info_error', { requestStartedEpochMs, error: error.message });
      }
    }
    await pause(Math.max(0, 250 - (Date.now() - requestStartedEpochMs)));
  }
} catch (error) { failure = error.message; record('diagnostic_error', { error: failure }); }
finally {
  // Attach pages only after startup observation to verify ownership and request normal quit.
  try {
    pages = await connectRaw(endpoint);
    let flyout;
    for (const page of pages.contexts().flatMap((context) => context.pages())) {
      if (await page.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null) === 'flyout') flyout = page;
    }
    if (!flyout) throw new Error('Owned flyout is unavailable; no termination attempted');
    status = await flyout.evaluate(() => window.__TAURI_INTERNALS__.invoke('validation_control', { action: 'status' }));
    if (status.pid !== child.pid || normalize(status.profileRoot) !== normalize(profile) || normalize(status.dataDir) !== normalize(dataDir) || !status.capturePaused) throw new Error('Native ownership validation failed; no termination attempted');
    record('verified_native_status', { status });
    record('native_trace', { trace: await flyout.evaluate(() => window.__TAURI_INTERNALS__.invoke('validation_control', { action: 'trace' })) });
    fs.writeFileSync(path.join(profile, 'instance.json'), JSON.stringify({ ...status, exe: config.exe, exeSha256, cdpPort: config.cdpPort, startedAt: new Date(launchEpochMs).toISOString(), observer: 'browser CDP process diagnosis; page CDP after startup collection only' }, null, 2));
    try { await flyout.evaluate(() => window.__TAURI_INTERNALS__.invoke('validation_control', { action: 'quit' })); }
    catch (error) { quitError = error.message; }
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      try { process.kill(child.pid, 0); } catch { exited = true; break; }
      await pause(100);
    }
    if (!exited) throw new Error('Owned process did not quit normally; no forced termination attempted');
  } catch (error) { failure ??= error.message; record('cleanup_error', { error: error.message }); }
  pages?.disconnect(); browser?.disconnect();
  fs.closeSync(raw);
  const summary = { purpose: 'separate startup diagnosis; not acceptance memory or CPU measurement', exeSha256,
    rootPid: child.pid, launchEpochMs, profileRoot: profile, processInfoSupported, browserVersion,
    processSnapshots: events.filter((e) => e.type === 'process_info').length,
    targetEvents: events.filter((e) => e.type.startsWith('Target.')).length,
    rawPath, status, exited, quitError, failure,
    limits: ['TargetInfo.pid, when present, is a runtime extension rather than a portable CDP contract.', 'Polling can miss short lived processes.', 'This run cannot assign roles retroactively to PIDs in an earlier memory run.'] };
  fs.writeFileSync(path.join(profile, 'process-diagnostic.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({ ...summary, status: undefined, browserVersion: browserVersion?.Browser }, null, 2));
}
process.exit(failure ? 1 : 0);
