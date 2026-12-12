// One fresh, pinned empty-profile CDP-overhead diagnostic. No product acceptance claim.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareStartupMemory } from './startup-memory.mjs';
import { connectRaw } from './cdp-raw.mjs';
import { captureHostContext } from './host-context.mjs';
import { summarizeCdpMemory } from './cdp-memory-summary.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const configFile = path.resolve(process.argv[2]);
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const same = (a, b) => path.resolve(a.replace(/^\\\\\?\\/, '')).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, '')).toLowerCase();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const profile = path.resolve(config.profileRoot);
assert.equal(process.platform, 'win32');
assert(['early', 'delayed'].includes(config.mode));
assert.equal(config.expectedSchema, 9);
assert.deepEqual(config.startupMemory, { samples: 60, intervalMs: 1000 });
assert(path.isAbsolute(config.exe) && path.isAbsolute(config.sourceManifest));
assert(same(config.dataDir, path.join(profile, 'appdata/PebbleNote')));
assert(same(config.fixture, path.join(profile, 'cdp-memory-fixture.json')));
assert.equal(fs.readFileSync(path.join(profile, '.pebblenote-validation'), 'utf8'), 'PebbleNote native validation\n');
assert(!fs.existsSync(path.join(profile, 'diagnostic-owner.json')), 'Fresh profile required');
assert(!fs.existsSync(config.evidenceDir), 'New evidence directory required');
assert.equal(hash(config.exe), config.expectedExeSha256);
assert.equal(hash(config.sourceManifest), config.expectedSourceManifestSha256);
assert.equal(hash(config.buildEvidence), config.expectedBuildEvidenceSha256);
assert.equal(hash(config.fixture), config.expectedFixtureSha256);
for (const [file, expected] of Object.entries(config.expectedHarnessSha256)) assert.equal(hash(path.join(here, file)), expected, `Harness changed: ${file}`);
const build = JSON.parse(fs.readFileSync(config.buildEvidence, 'utf8'));
assert.equal(build.executable.sha256, config.expectedExeSha256);
assert.equal(build.snapshotManifestSha256, config.expectedSourceManifestSha256);
const fixture = JSON.parse(fs.readFileSync(config.fixture, 'utf8'));
assert(fixture.synthetic && fixture.databaseSchema === 9 && fixture.notes === 0 && fixture.clips === 0);
assert(same(fixture.profileRoot, profile) && same(fixture.dataDir, config.dataDir));
assert.equal(fixture.sourceManifestSha256, config.expectedSourceManifestSha256);
assert.equal(hash(path.join(config.dataDir, 'pebblenote.db')), fixture.databaseSha256);
assert.equal(fs.readdirSync(path.join(profile, 'webview')).length, 0, 'Fresh WebView profile required');
const healthScript = String.raw`
import json,sqlite3,sys
from pathlib import Path
root=Path(sys.argv[1]).absolute()
assert root.resolve(strict=True)==root
for p in [root,root/'appdata',root/'appdata'/'PebbleNote',root/'webview',root/'appdata'/'PebbleNote'/'pebblenote.db']:
    st=p.lstat()
    assert not p.is_symlink() and not(getattr(st,'st_file_attributes',0)&0x400)
c=sqlite3.connect((root/'appdata'/'PebbleNote'/'pebblenote.db').as_uri()+'?mode=ro',uri=True)
r={'schema':c.execute('PRAGMA user_version').fetchone()[0], 'integrity':[x[0] for x in c.execute('PRAGMA integrity_check')],
   'foreignKeys':c.execute('PRAGMA foreign_key_check').fetchall(),'notes':c.execute('SELECT count(*) FROM notes').fetchone()[0],
   'clips':c.execute('SELECT count(*) FROM clips').fetchone()[0]}
assert r=={'schema':9,'integrity':['ok'],'foreignKeys':[],'notes':0,'clips':0}
c.close()
print(json.dumps(r))`;
const databaseHealth = JSON.parse(execFileSync(config.python, ['-c', healthScript, profile], { encoding: 'utf8', windowsHide: true }));
if (process.argv.includes('--check-only')) {
  console.log(JSON.stringify({ preparedOnly: true, mode: config.mode, databaseHealth, applicationStarted: false })); process.exit(0);
}
async function availablePort() {
  await new Promise((resolve, reject) => {
    const server = net.createServer(); server.once('error', reject);
    server.listen(config.cdpPort, '127.0.0.1', () => server.close(resolve));
  });
}
await availablePort(); // Before launch; no CDP request is made in the delayed sample window.
fs.mkdirSync(config.evidenceDir);
const write = (name, value) => fs.writeFileSync(path.join(profile, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const hostBefore = await captureHostContext(); write('host-before.json', hostBefore);
const sampler = await prepareStartupMemory(profile, config.startupMemory);
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('PEBBLENOTE_VALIDATION_') || key.startsWith('WEBVIEW2_')) delete env[key];
Object.assign(env, { APPDATA: path.join(profile, 'appdata'), WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview'),
  PEBBLENOTE_VALIDATION_ROOT: profile, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${config.cdpPort}` });
const logFd = fs.openSync(path.join(profile, 'process.log'), 'wx');
const launchEpochMs = Date.now();
const child = spawn(config.exe, [], { env, windowsHide: true, stdio: ['ignore', logFd, logFd] }); fs.closeSync(logFd);
let childError, childExit = null;
child.once('error', (error) => { childError = error; });
child.once('exit', (code, signal) => { childExit = { code, signal, epochMs: Date.now() }; });
let browser, page, firstCdpEpochMs = null, attachedEpochMs = null, memory, failure, postIdentity, postStatus, trace, runtime;
const shutdown = { requested: false, normalQuit: false, portClosed: false, forceTermination: false };
function ownedIdentity(status) {
  return status?.pid === child.pid && same(status.profileRoot, profile) && same(status.dataDir, config.dataDir)
    && status.capturePaused === true;
}
function identity(status) {
  return ownedIdentity(status) && status.windows?.length === 1 && status.windows[0].label === 'flyout' && status.windows[0].visible === false;
}
async function attach() {
  const deadline = Date.now() + 20000; let lastError;
  while (Date.now() < deadline) {
    if (childError || childExit) throw childError ?? new Error('Owned app exited before CDP verification');
    try {
      firstCdpEpochMs ??= Date.now();
      browser ??= await connectRaw(`http://127.0.0.1:${config.cdpPort}`);
      await browser.refreshPages();
      for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
        const label = await candidate.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null);
        if (label === 'flyout') { page = candidate; attachedEpochMs = Date.now(); return; }
      }
    } catch (error) { lastError = error; }
    await sleep(100);
  }
  throw new Error(`CDP attach failed: ${lastError?.message ?? 'no flyout'}`);
}
const control = (action) => page.evaluate((action) => window.__TAURI_INTERNALS__.invoke('validation_control', { action }), action);
try {
  assert(Number.isInteger(child.pid));
  write('diagnostic-owner.json', { pid: child.pid, launchEpochMs, exe: config.exe, exeSha256: config.expectedExeSha256, profileRoot: profile });
  sampler.start(child.pid, launchEpochMs);
  if (config.mode === 'early') await attach(); // Keeps Runtime.enable alive as in the original observer, without native status reads.
  await sampler.wait();
  memory = await sampler.complete({ fixtureKind: null, nativeReadiness: null, nativeFinal: null, ownedPid: child.pid,
    profileRoot: profile, diagnosticOnly: true, nativeVisibilityReadDuringSampling: false });
  if (config.mode === 'delayed') await attach();
  postStatus = await control('status');
  postIdentity = { confirmed: identity(postStatus), observedAtEpochMs: Date.now(), rootPid: child.pid };
  assert(postIdentity.confirmed, 'Post-sample PID/profile/paused/hidden-flyout identity mismatch');
  trace = await control('trace'); runtime = browser.version();
  write('post-sample-status.json', postStatus); write('post-sample-trace.json', trace);
  const steadyStart = memory.report.samples.at(-10)?.sampleStartedEpochMs;
  const beforeSteady = (event) => Number.isFinite(event.epochMs) && event.epochMs >= launchEpochMs && event.epochMs < steadyStart;
  assert(trace.some((event) => event.event === 'setup_complete' && beforeSteady(event)), 'Setup was not complete before the steady sample window');
  assert(trace.some((event) => event.event === 'webview_memory_target' && event.details.label === 'flyout'
    && event.details.level === 'low' && event.details.succeeded && beforeSteady(event)), 'No successful Low policy before the steady window');
  assert(trace.some((event) => event.event === 'webview_controller_visibility' && event.details.label === 'flyout'
    && event.details.visible === false && event.details.succeeded && beforeSteady(event)), 'No hidden controller trace before the steady window');
} catch (error) {
  failure = error.stack;
  if (!memory) memory = await sampler.cancel(error.message, { fixtureKind: null, ownedPid: child.pid, diagnosticOnly: true });
} finally {
  // Even failed observations only request normal quit after verifying this exact owned PID/profile.
  try {
    if (!childExit) {
      if (!page) await attach();
      const status = await control('status'); assert(ownedIdentity(status), 'No verified owned identity; no quit attempted');
      shutdown.requested = true;
      try { await control('quit'); } catch (error) { shutdown.callError = error.message; }
      const deadline = Date.now() + 35000;
      while (!childExit && Date.now() < deadline) await sleep(100);
      shutdown.normalQuit = childExit?.code === 0 && childExit?.signal === null;
      assert(shutdown.normalQuit, 'Owned process did not exit normally; no force termination attempted');
      while (Date.now() < deadline) {
        try { await fetch(`http://127.0.0.1:${config.cdpPort}/json/version`, { signal: AbortSignal.timeout(500) }); }
        catch { shutdown.portClosed = true; break; }
        await sleep(100);
      }
      assert(shutdown.portClosed, 'Owned debugging port did not close');
    }
  } catch (error) { failure ??= error.stack; shutdown.error = error.message; }
  browser?.disconnect();
  const hostAfter = await captureHostContext(); write('host-after.json', hostAfter);
  const result = summarizeCdpMemory({ mode: config.mode, memory: memory?.report, firstCdpEpochMs, attachedEpochMs, postIdentity, shutdown });
  const report = { schemaVersion: 1, purpose: 'CDP attachment memory diagnostic; never product acceptance', config,
    databaseHealth, launchEpochMs, ownedPid: child.pid, childExit, firstCdpEpochMs, attachedEpochMs, postIdentity, runtime,
    memory: memory ? { report: memory.path, raw: memory.rawPath, stderr: memory.stderrPath } : null,
    result, validRun: !failure && result.validRun, shutdown, failure, hostBefore, hostAfter,
    limits: ['Native identity/visibility are checked after sampling only; no existing acceptance gate is weakened.',
      'Both arms use the same devtools-enabled diagnostic build and remote-debugging port; neither is a production-memory result.',
      'Fresh UDF in every arm; OS file cache and unrelated host load are not controlled. AB/BA order limits but does not eliminate bias.',
      'External sampler is outside the measured process tree. CDP-side browser allocations remain inside it.',
      'Private working set errors remain null; commit is never substituted for resident bytes.',
      'Inherited sampler reports have null fixtureKind/absent native readiness and are deliberately not eligible for product acceptance.'] };
  write('run-summary.json', report);
  for (const name of fs.readdirSync(profile)) {
    const file = path.join(profile, name);
    if (fs.statSync(file).isFile()) fs.copyFileSync(file, path.join(config.evidenceDir, name), fs.constants.COPYFILE_EXCL);
  }
  const appLog = path.join(config.dataDir, 'logs/pebblenote.log');
  if (fs.existsSync(appLog)) fs.copyFileSync(appLog, path.join(config.evidenceDir, 'application.log'), fs.constants.COPYFILE_EXCL);
  console.log(JSON.stringify({ mode: config.mode, validRun: report.validRun, result, shutdown, failure, evidence: config.evidenceDir }, null, 2));
  process.exitCode = report.validRun ? 0 : 1;
}
