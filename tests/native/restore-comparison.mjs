// Runs one fresh legacy baseline, explicit candidate, or ordinary default policy.
// Pair order and native app ownership are coordinated externally.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureHostContext } from './host-context.mjs';
import { connectRaw } from './cdp-raw.mjs';
import { summarizeRestoreComparison } from './restore-comparison-summary.mjs';
import { RESTORE_OVERRIDE, restoreOverrideKeys, removeInheritedRestoreOverride, checkAbsentRestoreOverride } from './restore-environment.mjs';

const configFile = process.argv[2];
if (!configFile) throw new Error('Usage: restore-comparison.mjs CONFIG [--check-only]');
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, '')).toLowerCase();
const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const hashText = (value) => crypto.createHash('sha256').update(value).digest('hex');
assert(['baseline', 'candidate', 'default'].includes(config.comparisonMode));
assert(config.rawCdpOnly && config.startupMemory?.samples === 60 && config.startupMemory?.intervalMs === 1000);
assert.equal(fs.readFileSync(path.join(config.profileRoot, '.pebblenote-validation'), 'utf8'), 'PebbleNote native validation\n');
assert.equal(normalize(config.dataDir), normalize(path.join(config.profileRoot, 'appdata/PebbleNote')));
assert(!fs.existsSync(path.join(config.profileRoot, 'instance.json')), 'Fresh profile required');
assert.equal(hash(config.sourceManifest), config.expectedSourceManifestSha256, 'Source manifest changed');
for (const [file, expectedHash] of Object.entries(config.expectedHarnessSha256 ?? {})) assert.equal(hash(path.join(root, file)), expectedHash, `Harness changed: ${file}`);
const expectedNotes = JSON.parse(fs.readFileSync(config.expectedNotes, 'utf8'));
assert.equal(hash(config.expectedNotes), config.expectedNotesSha256, 'Expected synthetic documents changed');
assert.equal(expectedNotes.length, 10);
assert.equal(new Set(expectedNotes.map((n) => n.id)).size, 10);
assert(expectedNotes.every((n) => Number.isSafeInteger(n.id) && n.id > 0 && typeof n.content_text === 'string' && n.content_text.length > 1000));
const expectedPolicy = { baseline: 'legacy', candidate: '2', default: undefined }[config.comparisonMode];
assert.equal(config.env?.[RESTORE_OVERRIDE], expectedPolicy);
assert.deepEqual(restoreOverrideKeys(config.env ?? {}), config.comparisonMode === 'default' ? [] : [RESTORE_OVERRIDE]);
if (config.comparisonMode === 'default') assert.deepEqual(config.requireAbsentEnv, [RESTORE_OVERRIDE]);
const evidence = path.join(root, 'docs/evidence', config.runId);
assert(!fs.existsSync(evidence), 'Evidence directory must be new');
if (process.argv.includes('--check-only')) {
  console.log(JSON.stringify({ preparedOnly: true, profileRoot: config.profileRoot, mode: config.comparisonMode, expectedNotes: 10,
    requiresArtifactBinding: !config.expectedExeSha256, applicationStarted: false }));
  process.exit(0);
}
assert(typeof config.expectedExeSha256 === 'string' && /^[0-9a-f]{64}$/.test(config.expectedExeSha256), 'Completed artifact hash must be pinned before execution');
assert.equal(hash(config.exe), config.expectedExeSha256, 'Completed artifact hash changed');

const outputs = [];
const write = (name, value) => {
  const file = path.join(config.profileRoot, name);
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  outputs.push(file); return file;
};
async function run(script, args, name) {
  const file = path.join(config.profileRoot, name);
  const fd = fs.openSync(file, 'wx'); outputs.push(file);
  // Only config selects the policy; default must genuinely have no inherited override.
  const env = { ...process.env };
  const removedRestoreOverrideKeys = removeInheritedRestoreOverride(env);
  const restoreOverrideAbsent = checkAbsentRestoreOverride(env, [RESTORE_OVERRIDE]);
  write(`${name}.environment.json`, { script, mode: config.comparisonMode, removedRestoreOverrideKeys, restoreOverrideAbsent });
  const child = spawn(process.execPath, [path.join(root, script), ...args], { cwd: root, env, windowsHide: true, stdio: ['ignore', fd, fd] });
  try { return await new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); }); }
  finally { fs.closeSync(fd); }
}

const hostBefore = await captureHostContext(); write('host-before.json', hostBefore);
let launchExitCode, quitExitCode, instance, report, validation, failure, pages;
try {
  launchExitCode = await run('tests/native/launch-raw.mjs', [configFile], 'comparison-launch.log');
  const instancePath = path.join(config.profileRoot, 'instance.json');
  assert(fs.existsSync(instancePath), 'No verified ownership file; no termination attempted');
  instance = JSON.parse(fs.readFileSync(instancePath, 'utf8'));
  assert.equal(instance.exeSha256, config.expectedExeSha256);
  assert.equal(normalize(instance.profileRoot), normalize(config.profileRoot));
  assert(Number.isInteger(instance.pid));
  if (config.comparisonMode === 'default') {
    assert.equal(instance.environmentCheck?.key, RESTORE_OVERRIDE);
    assert.equal(instance.environmentCheck?.absent, true, 'Actual EXE spawn environment must prove the default override was absent');
  }
  report = JSON.parse(fs.readFileSync(instance.startupMemory.report, 'utf8'));
  // The launcher has finished all memory samples. Content reads cannot change their peak.
  pages = await connectRaw(`http://127.0.0.1:${config.cdpPort}`);
  const byLabel = new Map();
  for (const page of pages.contexts().flatMap((context) => context.pages())) {
    const label = await page.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null);
    if (label) byLabel.set(label, page);
  }
  const flyout = byLabel.get('flyout'); assert(flyout, 'Owned flyout unavailable');
  const invoke = (action) => flyout.evaluate((action) => window.__TAURI_INTERNALS__.invoke('validation_control', { action }), action);
  const status = await invoke('status');
  assert.equal(status.pid, instance.pid); assert.equal(normalize(status.profileRoot), normalize(config.profileRoot));
  assert.equal(normalize(status.dataDir), normalize(config.dataDir)); assert.equal(status.capturePaused, true);
  const trace = await invoke('trace'); write('restore-trace.json', trace); write('post-sample-status.json', status);
  const notes = [];
  for (const expected of expectedNotes) {
    const label = `note-${expected.id}`;
    const page = byLabel.get(label);
    const observed = page ? await page.evaluate(() => {
      const surface = document.querySelector('[data-note-surface]');
      const editors = [...document.querySelectorAll('.tiptap')];
      const title = surface?.querySelector('input[maxlength="100"]');
      return { generation: window.__PEBBLE_NOTE_GENERATION__, editorCount: editors.length,
        body: editors[0]?.textContent ?? null, editable: editors[0]?.getAttribute('contenteditable') === 'true',
        title: title?.value ?? null, titleEnabled: Boolean(title && !title.disabled), inert: Boolean(surface?.inert),
        alerts: [...document.querySelectorAll('[role="alert"]')].map((node) => node.textContent),
        documentReadyState: document.readyState };
    }) : { missing: true };
    const bodyMatches = observed.body === expected.content_text;
    const passed = bodyMatches && observed.title === expected.title && observed.editorCount === 1 && observed.editable
      && observed.titleEnabled && !observed.inert && observed.alerts.length === 0 && observed.documentReadyState === 'complete';
    notes.push({ label, ...observed, expectedBodySha256: hashText(expected.content_text), actualBodySha256: observed.body === null || observed.body === undefined ? null : hashText(observed.body), bodyMatches, passed });
  }
  write('note-body-checks.json', notes);
  validation = summarizeRestoreComparison({ mode: config.comparisonMode, report, trace, notes, expectedIds: expectedNotes.map((n) => n.id), requireMemoryPolicy: true });
  write('restore-validation.json', validation);
} catch (error) { failure = error.stack; }
finally {
  pages?.disconnect();
  if (instance) {
    try { quitExitCode = await run('tests/native/performance-control.mjs', [configFile, String(instance.pid), 'quit'], 'comparison-quit.log'); }
    catch (error) { failure ??= error.stack; }
  }
  const hostAfter = await captureHostContext(); write('host-after.json', hostAfter);
  fs.mkdirSync(evidence);
  const files = new Set([configFile, config.expectedNotes, path.join(config.profileRoot, 'performance-fixture.json'),
    path.join(config.profileRoot, 'instance.json'), path.join(config.profileRoot, 'process.log'),
    path.join(config.dataDir, 'logs/pebblenote.log'), instance?.startupMemory?.report, instance?.startupMemory?.raw,
    instance?.startupMemory?.stderr, ...outputs].filter((file) => file && fs.existsSync(file)));
  for (const file of files) fs.copyFileSync(file, path.join(evidence, path.basename(file)), fs.constants.COPYFILE_EXCL);
  const summary = { mode: config.comparisonMode, exeSha256: config.expectedExeSha256, sourceManifest: config.sourceManifest,
    sourceBoundary: config.sourceBoundary ?? 'Only the pinned executable/snapshot is represented; current working-tree equivalence is not implied.',
    sourceManifestSha256: config.expectedSourceManifestSha256, harnessSha256: config.expectedHarnessSha256,
    rootPid: instance?.pid, launchExitCode, quitExitCode, failure, evidence, hostBefore, hostAfter,
    validRun: !failure && launchExitCode === 0 && quitExitCode === 0 && validation?.validRun === true,
    result: validation ? { ...validation, ready: undefined, visible: undefined, notes: undefined } : null,
    cacheBoundary: 'Fresh WebView profile; OS file cache was not flushed or controlled. Pair order and shared-host load remain limitations.',
    noAdditionalSampling: 'Body/trace/status reads occur only after the unchanged60-sample launcher has completed. Host CPU is sampled only before launch and after normal quit.' };
  fs.writeFileSync(path.join(evidence, 'run-summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = summary.validRun ? 0 : 1;
}
