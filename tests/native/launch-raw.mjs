// Fresh isolated native startup, without ever connecting Playwright/focus emulation.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { connectRaw } from './cdp-raw.mjs';
import { prepareStartupMemory, startupMemoryOptions } from './startup-memory.mjs';
import { fileURLToPath } from 'node:url';
import { checkAbsentRestoreOverride } from './restore-environment.mjs';

const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const restartOwned = process.argv.includes('--restart-owned');
const memoryOptions = startupMemoryOptions(config.startupMemory);
const profile = path.resolve(config.profileRoot);
const dataDir = path.join(profile, 'appdata', 'PebbleNote');
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, '')).toLowerCase();
if (!config.rawCdpOnly || !path.isAbsolute(config.exe) || normalize(config.dataDir) !== normalize(dataDir)) throw new Error('Explicit raw-only isolated config required');
if (fs.readFileSync(path.join(profile, '.pebblenote-validation'), 'utf8') !== 'PebbleNote native validation\n') throw new Error('Missing exact profile marker');
const previousInstancePath = path.join(profile, 'instance.json');
let previousInstance;
if (fs.existsSync(previousInstancePath)) {
  if (!restartOwned) throw new Error('Fresh profile required; never reuse a process/profile previously observed by Playwright');
  previousInstance = JSON.parse(fs.readFileSync(previousInstancePath, 'utf8'));
  if (previousInstance.observer !== 'raw CDP from first connection; never Playwright/focus emulation'
    || normalize(previousInstance.profileRoot) !== normalize(profile)
    || normalize(previousInstance.dataDir) !== normalize(dataDir)
    || normalize(previousInstance.exe) !== normalize(config.exe)
    || previousInstance.exeSha256 !== config.expectedExeSha256 || !Number.isInteger(previousInstance.pid)) {
    throw new Error('Restart requires the exact owned raw-only profile and artifact');
  }
  let alive = true;
  try { process.kill(previousInstance.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
  if (alive) throw new Error('Previous owned PID is still running; no termination attempted');
} else if (restartOwned) throw new Error('No owned raw instance exists to restart');
const exeSha256 = crypto.createHash('sha256').update(fs.readFileSync(config.exe)).digest('hex');
if (exeSha256 !== config.expectedExeSha256) throw new Error('Pinned executable hash changed');
try {
  const response = await fetch(`http://127.0.0.1:${config.cdpPort}/json/version`, { signal: AbortSignal.timeout(500) });
  if (response.ok) throw new Error('CDP port occupied');
} catch (error) { if (error.message === 'CDP port occupied') throw error; }
const env = { ...process.env, ...config.env, APPDATA: path.join(profile, 'appdata'),
  WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview'), PEBBLENOTE_VALIDATION_ROOT: profile,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${config.cdpPort}` };
const environmentCheck = config.requireAbsentEnv ? checkAbsentRestoreOverride(env, config.requireAbsentEnv) : null;
let fixtureKind = null;
if (memoryOptions) {
  const fixturePath = path.join(profile, 'performance-fixture.json');
  if (fs.existsSync(fixturePath)) {
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    if (fixture.synthetic !== true || normalize(fixture.profileRoot) !== normalize(profile)) throw new Error('Startup memory fixture/profile identity mismatch');
    fixtureKind = fixture.visibleNotes === 10 ? 'ten-notes' : fixture.visibleNotes === 0 ? 'idle' : null;
  }
}
// The ready acknowledgement includes Add-Type completion. Only after that do we
// launch the owned child; the sampler receives its PID before any CDP work.
const sampler = memoryOptions ? await prepareStartupMemory(profile, memoryOptions) : null;
let browser, status, page, instance, child, launchError;
let nativeReadiness = null;
let nativeFinal = null;
let launchEpochMs = null;
function nativeMemoryState(value) {
  const notes = value.windows.filter((window) => /^note-\d+$/.test(window.label));
  const identity = value.pid === child.pid && normalize(value.profileRoot) === normalize(profile)
    && normalize(value.dataDir) === normalize(dataDir) && value.capturePaused === true;
  const expectedWindows = fixtureKind === 'idle'
    ? notes.length === 0 && value.windows.every((window) => !window.visible)
    : fixtureKind === 'ten-notes' && notes.length === 10 && notes.every((window) => window.visible);
  return { confirmed: identity && expectedWindows, identityConfirmed: identity, expectedWindowsConfirmed: expectedWindows,
    fixtureKind, rootPid: value.pid, observedAtEpochMs: Date.now(), capturePaused: value.capturePaused, windows: value.windows };
}
try {
const log = fs.openSync(path.join(profile, 'process.log'), 'a');
launchEpochMs = Date.now();
const startedAt = new Date(launchEpochMs).toISOString();
child = spawn(config.exe, [], { env, windowsHide: true, detached: true, stdio: ['ignore', log, log] });
child.unref(); fs.closeSync(log);
let spawnError;
child.once('error', (error) => { spawnError = error; });
if (sampler && child.pid) sampler.start(child.pid, launchEpochMs);
for (let attempt = 0; attempt < 300; attempt++) {
  if (spawnError) throw spawnError;
  try {
    if (!browser) browser = await connectRaw(`http://127.0.0.1:${config.cdpPort}`);
    await browser.refreshPages();
    for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
      if (await candidate.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null) !== 'flyout') continue;
      page = candidate;
      status = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('validation_control', { action: 'status' }));
      if (status) break;
    }
    if (status) break;
  } catch { /* wait for this newly spawned process, never attach another port */ }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
if (!status || status.pid !== child.pid || normalize(status.profileRoot) !== normalize(profile) || normalize(status.dataDir) !== normalize(dataDir) || !status.capturePaused) throw new Error('Native raw startup isolation failed');
if (sampler && fixtureKind) {
  const readyStart = Date.now();
  while (true) {
    nativeReadiness = nativeMemoryState(status);
    if (nativeReadiness.confirmed) break;
    if (Date.now() - readyStart >= 15000) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    status = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('validation_control', { action: 'status' }));
  }
}
const initialDocumentVisibility = await page.evaluate(() => ({ hidden: document.hidden, visibilityState: document.visibilityState, hasFocus: document.hasFocus() }));
instance = { ...status, exe: config.exe, startedAt, exeSha256, cdpPort: config.cdpPort, observer: 'raw CDP from first connection; never Playwright/focus emulation', initialDocumentVisibility, environmentCheck };
if (previousInstance) instance.previousOwnedInstance = { pid: previousInstance.pid, startedAt: previousInstance.startedAt, exeSha256: previousInstance.exeSha256 };
// Preserve ownership as soon as isolation is verified, even if collection later fails.
fs.writeFileSync(path.join(profile, 'instance.json'), JSON.stringify(instance, null, 2) + '\n');
} catch (error) { launchError = error; }
if (sampler) {
  if (!launchError) {
    await sampler.wait();
    try {
      const finalStatus = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('validation_control', { action: 'status' }));
      nativeFinal = nativeMemoryState(finalStatus);
    } catch (error) {
      nativeFinal = { confirmed: false, fixtureKind, rootPid: child?.pid ?? null, observedAtEpochMs: Date.now(), error: error.message };
    }
  }
  const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const context = { fixtureKind, nativeReadiness, nativeFinal, profileRoot: profile, dataDir, exe: config.exe, exeSha256,
    ownedPid: child?.pid ?? null, buildSourceManifest: config.sourceManifest ?? null,
    launcherSha256: hash(fileURLToPath(import.meta.url)), helperSha256: hash(path.join(here, 'startup-memory.mjs')),
    memoryHelperSha256: hash(path.join(here, 'performance-memory.ps1')),
    observer: 'raw CDP only; sampler prepared before owned app launch', startupError: launchError?.message ?? null };
  const memory = launchError ? await sampler.cancel(launchError.message, context) : await sampler.complete(context);
  if (instance) {
    instance.startupMemory = { report: memory.path, raw: memory.rawPath, stderr: memory.stderrPath,
      complete: memory.report.complete, acceptance: memory.report.acceptance };
    fs.writeFileSync(path.join(profile, 'instance.json'), JSON.stringify(instance, null, 2) + '\n');
  }
  if (!memory.report.complete && !launchError) launchError = new Error(`Startup memory collection incomplete; see ${memory.path}`);
}
await browser?.disconnect();
if (launchError) throw launchError;
process.stdout.write(JSON.stringify(instance, null, 2) + '\n');
process.exit(0);
