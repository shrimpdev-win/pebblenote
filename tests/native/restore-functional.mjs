// Functional production-default restore regressions: no startup memory/timing claim.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { connectRaw } from './cdp-raw.mjs';
import { NativeApp, installProbe, releaseSaves, events, edit } from './recovery.mjs';
import { checkForeground, checkWindowOrder, checkCompleteTrace, checkBodyGenerations, checkMemoryPolicy, checkRestoreConcurrency, checkNativeMemoryTransition, checkRecreatedSurface, checkStructuredEditorDocument } from './restore-functional-checks.mjs';
import { startOwnedSentinel, checkControlledForeground, bindOwnedSentinelEnvironment } from './owned-focus-sentinel.mjs';
import { RESTORE_OVERRIDE, checkAbsentRestoreOverride, removeInheritedRestoreOverride } from './restore-environment.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const configFile = path.resolve(process.argv[2]);
const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
const expected = JSON.parse(await fs.readFile(config.expectedNotes, 'utf8'));
const hash = async (file) => crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function endpointClosed() {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: config.cdpPort });
    const finish = (closed) => { socket.destroy(); resolve(closed); };
    socket.once('connect', () => finish(false));
    socket.once('error', (error) => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(500, () => finish(false));
  });
}
async function verifyEndpointClosed() { await until(endpointClosed, 'owned CDP endpoint closes after quit', 15000); }
const same = (a, b) => path.resolve(a.replace(/^\\\\\?\\/, '')).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, '')).toLowerCase();
async function until(fn, message, timeout = 20000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (error) { last = error; }
    await sleep(50);
  }
  throw new Error(`${message}: ${last?.message ?? 'timed out'}`);
}
assert(['order-flush', 'transition'].includes(config.mode));
assert.equal(config.restorePolicy, 'default');
assert.deepEqual(config.requireAbsentEnv, [RESTORE_OVERRIDE]);
checkAbsentRestoreOverride(config.env ?? {}, config.requireAbsentEnv);
// This dedicated runner owns its environment. Remove inherited overrides once
// so both the raw first launch and NativeApp transition/restart launches omit it.
const inheritedOverrideKeysRemoved = removeInheritedRestoreOverride(process.env);
const inheritedSentinelEnvironment = bindOwnedSentinelEnvironment(process.env);
assert.deepEqual(bindOwnedSentinelEnvironment({ ...config.env }).removedKeys, [], 'Sentinel identity comes only from this launcher-owned ready helper');
assert.equal(await hash(config.expectedNotes), config.expectedNotesSha256);
assert.equal(await hash(config.sourceManifest), config.expectedSourceManifestSha256);
assert.equal(expected.length, 10);
await fs.mkdir(config.evidenceDir); // Existing evidence is never overwritten.
const report = { suite: 'Native production-default restore functional regressions', mode: config.mode, status: 'running', startedAt: new Date().toISOString(),
  config, sourceBoundary: config.sourceBoundary, processLog: [], launches: [], scenarios: [], cleanup: [],
  environmentChecks: [], inheritedOverrideKeysRemoved, inheritedSentinelEnvironment, sentinelReturnGrants: [],
  isolation: { syntheticOnly: true, clipboardCalls: 0, nativeInputCalls: 0, titleOrOtherAppContentReads: 0 },
  limitations: ['Current host/OS only; no new performance claim', 'DOM editing after the focus phase is generated input in owned validation WebViews', 'Native visible trace is not compositor pixel evidence'] };
const runnerFiles = ['restore-functional.mjs', 'restore-functional-checks.mjs', 'restore-window-observer.ps1', 'restore-environment.mjs', 'recovery.mjs', 'cdp-raw.mjs', 'owned-focus-sentinel.mjs', 'passive-show-probe.cs', 'passive-show-probe.ps1'];
report.runnerHashes = Object.fromEntries(await Promise.all(runnerFiles.map(async (f) => [`tests/native/${f}`, await hash(path.join(root, 'tests/native', f))])));
const app = new NativeApp(config, report);
let raw, rawControl, directChild, observer, observerExit, observerError = '', observerRecords = [], observedText = '', launchEpochMs;
let attached = false, heldPages = [], expectedAfter = expected;
let sentinel, sentinelGrant, requestSequence = 2;
const persist = () => fs.writeFile(path.join(config.evidenceDir, 'functional-results.json'), JSON.stringify(report, null, 2) + '\n');
const invoke = (page, command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
async function grantSentinelReturn(phase, foregroundHwnd) {
  let grant;
  try {
    // Preserve a rejected Tauri error as data: raw CDP otherwise reports only
    // "Uncaught (in promise)", hiding the actual native permission precondition.
    const result = await rawControl.evaluate(async () => {
      try { return { ok: true, value: await window.__TAURI_INTERNALS__.invoke('validation_control', { action: 'grant_owned_sentinel_foreground' }) }; }
      catch (error) { return { ok: false, error: typeof error === 'string' ? error : error?.message ?? String(error) }; }
    });
    if (!result.ok) throw new Error(result.error);
    grant = result.value;
  }
  catch (error) {
    report.sentinelReturnGrants.push({ phase, status: 'incomplete_permission_precondition', error: String(error) });
    throw new Error(`inconclusive: owned sentinel return permission unavailable before ${phase}: ${error}`);
  }
  assert(grant.succeeded && grant.identitiesUnchanged && grant.activated === false);
  assert.equal(grant.sentinelPid, sentinel.ready.pid); assert.equal(grant.sentinelHwnd, sentinel.ready.hwnd);
  assert.equal(grant.foregroundPid, app.pid); assert.equal(grant.foregroundHwnd, foregroundHwnd);
  assert(Number.isInteger(grant.callerThread) && grant.callerThread > 0);
  assert(Number.isInteger(grant.uiThread) && grant.uiThread > 0);
  assert.equal(grant.uiThread, grant.foregroundThread, 'Permission grant must execute on the actual owned foreground UI thread');
  assert(grant.ownedGui && typeof grant.ownedGui.succeeded === 'boolean');
  if (!grant.ownedGui.succeeded) {
    assert.notEqual(grant.ownedGui.errorCode, null);
    for (const field of ['flags', 'activeHwnd', 'focusHwnd', 'menuOwnerHwnd', 'captureHwnd']) assert.equal(grant.ownedGui[field], null);
  }
  report.sentinelReturnGrants.push({ phase, grant }); await persist();
  return grant;
}
async function pageMap(browser) {
  await browser.refreshPages?.();
  const map = new Map();
  for (const page of browser.contexts().flatMap((c) => c.pages())) {
    const label = await page.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null);
    if (label) map.set(label, page);
  }
  return map;
}
async function bodyChecks(browser, notes, structured = false) {
  const map = await pageMap(browser); const checks = [];
  for (const note of notes) {
    const label = `note-${note.id}`, page = map.get(label); assert(page, `${label} missing`);
    const observed = await page.evaluate((readStructured) => {
      const element = document.querySelector('.tiptap'), editor = element?.editor;
      if (readStructured && (!editor || typeof editor.getJSON !== 'function' || typeof editor.getText !== 'function')) throw new Error('Live Tiptap editor is required for exact document verification');
      return { body: readStructured ? editor.getText({ blockSeparator: '\n' }).replace(/\n{2,}/g, '\n').trim() : element?.textContent,
        rawDomText: element?.textContent, doc: readStructured ? editor.getJSON() : undefined,
        title: document.querySelector('input[maxlength="100"]')?.value,
        editable: element?.getAttribute('contenteditable') === 'true',
        alerts: [...document.querySelectorAll('[role="alert"]')].map((n) => n.textContent), generation: window.__PEBBLE_NOTE_GENERATION__ };
    }, structured);
    assert.equal(observed.body, note.content_text, `${label} complete body`);
    assert.equal(observed.title, note.title, `${label} title`);
    assert(observed.editable && observed.alerts.length === 0, `${label} ready editor without error`);
    if (structured) observed.structuredCheck = checkStructuredEditorDocument(observed, { doc: note.doc, contentText: note.content_text });
    checks.push({ label, ...observed });
  }
  return checks;
}
async function traceComplete(control) {
  return until(async () => {
    const trace = await invoke(control, 'validation_control', { action: 'trace' });
    return trace.some((e) => e.event === 'restore_complete') ? trace : null;
  }, 'all ten restored surfaces complete', 45000);
}
async function stopObserver() {
  if (!observer) return;
  if (observerExit === undefined) {
    await fs.appendFile(path.join(config.profileRoot, 'window-observer-control.txt'), 'STOP\n');
    await until(() => observerExit !== undefined, 'observer requested shutdown');
  }
  report.observerExitCode = observerExit; report.observerStderr = observerError;
  assert.equal(observerExit, 0, observerError); assert.equal(observerError, '');
  assert(observerRecords.findLast((r) => r.event === 'stopped')?.requested, 'Observer must stop by request');
}
async function passiveStartup() {
  if (config.controlledForeground) sentinel = await startOwnedSentinel(config.profileRoot);
  const controlFile = path.join(config.profileRoot, 'window-observer-control.txt');
  await fs.writeFile(controlFile, '', { flag: 'wx' });
  observer = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'tests/native/restore-window-observer.ps1'), '-ProfileRoot', config.profileRoot], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  observer.stdout.on('data', (bytes) => {
    observedText += bytes.toString('utf8'); let pos;
    while ((pos = observedText.indexOf('\n')) >= 0) {
      const line = observedText.slice(0, pos).trim(); observedText = observedText.slice(pos + 1);
      if (line) { try { observerRecords.push(JSON.parse(line)); } catch { observerError += line; } }
    }
  });
  observer.stderr.on('data', (bytes) => { observerError += bytes.toString('utf8'); });
  observer.on('error', (error) => { observerError += String(error); observerExit = -1; });
  observer.on('close', (code) => { observerExit = code; });
  await until(() => { if (observerExit !== undefined) throw new Error(observerError); return observerRecords.some((r) => r.event === 'ready'); }, 'native observer ready', 30000);
  const logFile = path.join(config.profileRoot, 'process.log'), fd = openSync(logFile, 'wx');
  const env = { ...process.env, ...config.env, APPDATA: path.join(config.profileRoot, 'appdata'),
    PEBBLENOTE_VALIDATION_ROOT: config.profileRoot, WEBVIEW2_USER_DATA_FOLDER: path.join(config.profileRoot, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${config.cdpPort}` };
  const sentinelEnvironment = bindOwnedSentinelEnvironment(env, sentinel?.ready ?? null);
  const environmentCheck = checkAbsentRestoreOverride(env, config.requireAbsentEnv);
  launchEpochMs = Date.now();
  directChild = spawn(config.exe, [], { env, windowsHide: true, stdio: ['ignore', fd, fd] }); closeSync(fd);
  directChild.on('error', (error) => { report.launchError = String(error); });
  app.pid = directChild.pid;
  assert(Number.isInteger(app.pid));
  report.environmentChecks.push({ at: Date.now(), pid: app.pid, ...environmentCheck });
  report.sentinelEnvironment = { pid: app.pid, ...sentinelEnvironment };
  await fs.appendFile(controlFile, `PID ${app.pid}\n`);
  if (sentinel) sentinelGrant = await sentinel.allow(app.pid);
  await until(async () => {
    if (report.launchError) throw new Error(report.launchError);
    raw ??= await connectRaw(app.endpoint);
    rawControl = (await pageMap(raw)).get('flyout');
    return rawControl;
  }, 'owned raw control', 35000);
  const initial = await invoke(rawControl, 'validation_control', { action: 'status' });
  assert.equal(initial.pid, app.pid); assert(same(initial.profileRoot, app.root) && same(initial.dataDir, app.data) && initial.capturePaused);
  report.rawLaunch = { pid: app.pid, launchEpochMs, status: initial, observer: 'Raw CDP only through native foreground/order observation' };
  const trace = await traceComplete(rawControl);
  if (sentinel) {
    const firstCreate = trace.find((e) => e.event === 'restore_create_begin');
    assert(firstCreate && sentinelGrant.qpcFrequency === firstCreate.qpcFrequency && sentinelGrant.qpcTicks < firstCreate.qpcTicks,
      'Owned foreground permission must precede even the first restored note creation');
  }
  const traceCheck = checkCompleteTrace(trace, expected);
  const bodies = await bodyChecks(raw, expected);
  checkBodyGenerations(bodies, trace);
  const status = await invoke(rawControl, 'validation_control', { action: 'status' });
  const handles = status.windows.filter((w) => /^note-\d+$/.test(w.label)).map((w) => Number(w.hwnd));
  const snapshots = [];
  for (const request of [1, 2]) {
    await fs.appendFile(controlFile, `SNAPSHOT ${request} ${handles.join(',')}\n`);
    const snapshot = await until(() => observerRecords.find((r) => r.event === 'snapshot' && r.request === request), 'z-order snapshot');
    snapshots.push({ native: snapshot, checked: checkWindowOrder(expected, status, snapshot) });
    await sleep(100);
  }
  assert.deepEqual(snapshots[0].checked, snapshots[1].checked, 'Stable repeated native z observation');
  const db = await app.dbAction('snapshot');
  for (const note of expected) assert.equal(db.notes.find((n) => n.id === note.id).z, note.z, 'Passive startup must preserve saved z');
  report.scenarios.push({ name: 'passive-startup-native-order', status: 'passed', trace, traceCheck, bodies, nativeStatus: status, snapshots });
  if (sentinel) {
    await controlledPresentation();
    await stopObserver();
    report.sentinel = await sentinel.stop();
  } else {
    await stopObserver();
    try {
      const foreground = checkForeground(observerRecords, app.pid, launchEpochMs, observerExit);
      report.scenarios.push({ name: 'passive-startup-foreground', status: 'passed', foreground });
    } catch (error) {
      report.scenarios.push({ name: 'passive-startup-foreground', status: /inconclusive/.test(error.message) ? 'inconclusive' : 'failed', error: { message: error.message, stack: error.stack } });
    }
  }
  await persist();
  raw.disconnect(); raw = null; rawControl = null;
  await app.connect(app.pid); attached = true; // Deliberately after observer has exited.
}
async function observeNativeHandles(handles) {
  const request = ++requestSequence;
  await fs.appendFile(path.join(config.profileRoot, 'window-observer-control.txt'), `SNAPSHOT ${request} ${handles.join(',')}\n`);
  return until(() => observerRecords.find((r) => r.event === 'snapshot' && r.request === request), 'native state snapshot');
}
async function nativeSnapshot(status, count = 10) {
  const handles = status.windows.filter((w) => /^note-\d+$/.test(w.label)).map((w) => Number(w.hwnd));
  const snapshot = await observeNativeHandles(handles);
  assert.equal(snapshot.windows.length, count);
  assert.equal(new Set(handles).size, count);
  assert.deepEqual(snapshot.windows.map((window) => window.hwnd).sort((a, b) => a - b), [...handles].sort((a, b) => a - b));
  for (const window of snapshot.windows) {
    assert(window.owned && window.validBefore && window.validAfter && window.pid === app.pid && window.enabled);
    assert.equal(window.styleError, 0); assert.equal(window.exStyle & 0x08000000, 0, 'NOACTIVATE must be removed after every scoped operation');
  }
  return snapshot;
}
async function controlledPresentation() {
  const phases = [];
  const id = expected[0].id;
  const labels = expected.map((note) => `note-${note.id}`);
  async function observeMemoryPolicy(activeLabel = null, visiblePassive = false, observedLabels = labels) {
    const pages = await pageMap(raw);
    const focusAndMemory = [];
    for (const label of observedLabels) {
      // Awaited native getters also put an app UI-queue boundary before the trace.
      const taoFocused = await invoke(rawControl, 'plugin:window|is_focused', { label });
      const dom = await pages.get(label).evaluate(() => ({ hasFocus: document.hasFocus(), hidden: document.hidden, visibilityState: document.visibilityState }));
      focusAndMemory.push({ label, taoFocused, dom });
    }
    const trace = await invoke(rawControl, 'validation_control', { action: 'trace' });
    for (const item of focusAndMemory) item.lastMemoryTarget = trace.findLast((event) => event.event === 'webview_memory_target' && event.details.label === item.label) ?? null;
    const memoryCheck = checkMemoryPolicy(observedLabels, focusAndMemory, activeLabel, { visiblePassive });
    return { focusAndMemory, memoryCheck, trace };
  }
  async function stable(name, visible) {
    const status = await until(async () => {
      const state = await invoke(rawControl, 'validation_control', { action: 'status' });
      const notes = state.windows.filter((w) => /^note-\d+$/.test(w.label));
      return notes.length === 10 && notes.every((w) => w.visible === visible) ? state : null;
    }, `${name} native visibility`);
    // Allow delayed Tauri focus notifications to be processed before checking DB z.
    await sleep(100);
    const snapshot = await nativeSnapshot(status);
    const db = await app.dbAction('snapshot');
    for (const note of expected) assert.equal(db.notes.find((n) => n.id === note.id).z, note.z, `${name}: passive notification must not change saved z`);
    const order = visible ? checkWindowOrder(expected, status, snapshot) : null;
    await until(() => observeMemoryPolicy(null, visible), `${name}: all inactive memory targets reach Low`, 5000);
    await sleep(100);
    const observation = await observeMemoryPolicy(null, visible);
    const checkpoint = await sentinel.checkpoint();
    const stableSnapshot = await nativeSnapshot(status);
    assert.equal(stableSnapshot.foregroundHwnd, checkpoint.foregroundHwnd);
    assert.equal(stableSnapshot.foregroundPid, checkpoint.foregroundPid);
    phases.push({ name, status, snapshot, stableSnapshot, checkpoint, order, ...observation, savedZ: db.notes.map((n) => ({ id: n.id, z: n.z })) });
    return snapshot;
  }
  await stable('initial-restored', true);
  for (const opacity of [50, 100]) {
    await invoke(rawControl, 'note_patch', { id, patch: { bgOpacity: opacity, bgTransparent: false } });
    await stable(`visible-shadow-opacity-${opacity}`, true);
  }
  assert.equal(await invoke(rawControl, 'notes_toggle_all'), false);
  await stable('hide-all', false);
  for (const opacity of [50, 100]) {
    await invoke(rawControl, 'note_patch', { id, patch: { bgOpacity: opacity, bgTransparent: false } });
    await stable(`hidden-shadow-opacity-${opacity}`, false);
  }
  assert.equal(await invoke(rawControl, 'notes_toggle_all'), true);
  await stable('show-all-existing', true);
  assert.equal(await invoke(rawControl, 'notes_toggle_all'), false);
  await stable('hide-all-again', false);
  assert.equal(await invoke(rawControl, 'notes_toggle_all'), true);
  await stable('show-all-again', true);
  const passiveEnd = await sentinel.checkpoint();
  const foreground = checkControlledForeground(observerRecords, sentinel, app.pid, launchEpochMs, passiveEnd);
  const passiveTrace = await invoke(rawControl, 'validation_control', { action: 'trace' });
  assert(!passiveTrace.some((e) => e.event === 'note_focus_notification' && e.details.foreground === true), 'Passive target notifications must not count as native foreground');
  const passiveNormalTargets = phases.flatMap((phase) => phase.focusAndMemory.filter((item) => item.lastMemoryTarget?.details.level === 'normal').map((item) => ({ phase: phase.name, ...item })));
  report.scenarios.push({ name: 'controlled-passive-focus-shadow-and-hide-show', status: 'passed', grant: sentinelGrant, foreground, phases, trace: passiveTrace,
    memoryObservation: { passiveNormalTargets, allInactiveLatestTargetsLow: true, boundary: 'Latest successful target plus native activity checked; memory usage is not sampled in this functional run' } });
  await persist();
  // The passive observation interval ends above. Explicit focus is now intentional
  // and restricted to an owned synthetic note.
  const nativeBefore = await observeMemoryPolicy(null, true);
  const candidates = nativeBefore.focusAndMemory.filter((item) => item.dom.hasFocus);
  assert(candidates.length > 0, 'not_exercised: native activation requires an already internally focused background WebView');
  const nativeTarget = candidates.find((item) => item.label !== `note-${id}`) ?? candidates[0];
  const nativeStatus = await invoke(rawControl, 'validation_control', { action: 'status' });
  const targetWindow = nativeStatus.windows.find((window) => window.label === nativeTarget.label);
  assert(targetWindow?.visible);
  await sentinel.checkpoint();
  report.nativeActivationAttempt = { target: nativeTarget, nativeWindow: targetWindow, before: nativeBefore, mechanism: 'Owned helper SetForegroundWindow only; no note_show, normal, low, hide or generated input commands' };
  await persist();
  const nativeActivation = await sentinel.activateOwned(app.pid, Number(targetWindow.hwnd));
  report.nativeActivationAttempt.activation = nativeActivation;
  await persist();
  const nativeNormal = await until(async () => {
    const observed = await observeMemoryPolicy(nativeTarget.label);
    const checked = checkNativeMemoryTransition(observed.focusAndMemory, nativeTarget.label, true, nativeActivation);
    return { ...observed, checked };
  }, 'native foreground alone changes internally focused WebView from Low to Normal', 5000);
  await sleep(100);
  const nativeNormalStable = await observeMemoryPolicy(nativeTarget.label);
  checkNativeMemoryTransition(nativeNormalStable.focusAndMemory, nativeTarget.label, true, nativeActivation);
  const nativeFocusedSnapshot = await nativeSnapshot(nativeStatus);
  assert.equal(nativeFocusedSnapshot.foregroundHwnd, Number(targetWindow.hwnd));
  assert.equal(nativeFocusedSnapshot.foregroundPid, app.pid);
  await grantSentinelReturn('native-roundtrip-return', Number(targetWindow.hwnd));
  const sentinelActivation = await sentinel.selfActivate();
  report.nativeActivationAttempt.sentinelActivation = sentinelActivation;
  await persist();
  const nativeLow = await until(async () => {
    const observed = await observeMemoryPolicy(null, true);
    const checked = checkNativeMemoryTransition(observed.focusAndMemory, nativeTarget.label, false, sentinelActivation);
    return { ...observed, checked };
  }, 'native foreground loss alone returns the still-visible WebView to Low', 5000);
  await sleep(100);
  const nativeLowStable = await observeMemoryPolicy(null, true);
  checkNativeMemoryTransition(nativeLowStable.focusAndMemory, nativeTarget.label, false, sentinelActivation);
  const restoredSentinel = await sentinel.checkpoint();
  const returnStatus = await invoke(rawControl, 'validation_control', { action: 'status' });
  assert(returnStatus.windows.filter((window) => /^note-\d+$/.test(window.label)).every((window) => window.visible), 'Native focus roundtrip must keep every note visible');
  const returnedSnapshot = await nativeSnapshot(returnStatus);
  assert.equal(returnedSnapshot.foregroundHwnd, restoredSentinel.foregroundHwnd);
  report.scenarios.push({ name: 'native-foreground-roundtrip-without-app-focus-commands', status: 'passed', target: nativeTarget,
    nativeActivation, nativeNormal, nativeNormalStable, nativeFocusedSnapshot, sentinelActivation, nativeLow, nativeLowStable, restoredSentinel, returnedSnapshot,
    inputScope: 'SetForegroundWindow on only the previously granted owned app HWND and owned sentinel; no physical click/keyboard/IME claim' });
  await persist();
  await invoke(rawControl, 'note_show', { id });
  const focused = await until(async () => {
    const status = await invoke(rawControl, 'validation_control', { action: 'status' });
    const noteWindow = status.windows.find((w) => w.label === `note-${id}`);
    const snapshot = await nativeSnapshot(status);
    return snapshot.foregroundHwnd === Number(noteWindow.hwnd) && snapshot.foregroundPid === app.pid ? { status, snapshot } : null;
  }, 'explicit note_show gives actual native foreground');
  await until(() => observeMemoryPolicy(`note-${id}`), 'explicit foreground Normal and other notes Low', 5000);
  await sleep(100);
  const memory = await observeMemoryPolicy(`note-${id}`);
  const stableFocus = await nativeSnapshot(focused.status);
  assert.equal(stableFocus.foregroundHwnd, focused.snapshot.foregroundHwnd);
  assert.equal(stableFocus.foregroundPid, app.pid);
  const raised = await until(async () => {
    const note = await invoke(rawControl, 'note_get', { id }); return note.z > Math.max(...expected.map((n) => n.z)) ? note : null;
  }, 'explicit native focus raises saved z');
  const page = (await pageMap(raw)).get(`note-${id}`);
  const suffix = ' [generated focus input]';
  await page.evaluate(() => {
    const editor = document.querySelector('.tiptap'); editor.focus();
    const range = document.createRange(); range.selectNodeContents(editor); range.collapse(false);
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await page.send('Input.insertText', { text: suffix });
  const saved = await until(async () => {
    const note = await invoke(rawControl, 'note_get', { id }); return note.contentText === expected[0].content_text + suffix ? note : null;
  }, 'generated CDP text reaches actual editor and native save');
  assert.equal(saved.title, expected[0].title);
  report.scenarios.push({ name: 'explicit-native-focus-and-generated-editor-input', status: 'passed', focused, stableFocus, memory, raised: { id, z: raised.z }, saved: { id, contentText: saved.contentText },
    inputScope: 'Raw CDP Input.insertText after native foreground ownership and DOM selection; this is not an OS physical-keyboard claim' });
  await persist();
  const label = `note-${id}`;
  const previous = { label, hwnd: focused.snapshot.foregroundHwnd, generation: await page.evaluate(() => window.__PEBBLE_NOTE_GENERATION__) };
  const beforeCloseStatus = await invoke(rawControl, 'validation_control', { action: 'status' });
  const beforeClose = await nativeSnapshot(beforeCloseStatus);
  assert.equal(beforeClose.foregroundHwnd, previous.hwnd, 'Recreation case must close the active note');
  await grantSentinelReturn('before-active-note-destruction', previous.hwnd);
  await invoke(rawControl, 'note_hide', { id }); // Real flush + DestroyWindow; no direct DB modification.
  const closedStatus = await until(async () => {
    const status = await invoke(rawControl, 'validation_control', { action: 'status' });
    return !status.windows.some((window) => window.label === label) && page.isClosed() ? status : null;
  }, 'active note label and old CDP target are destroyed');
  const closedSnapshot = await until(async () => {
    const snapshot = await observeNativeHandles([previous.hwnd]);
    return snapshot.windows.length === 1 && !snapshot.windows[0].validBefore && !snapshot.windows[0].validAfter ? snapshot : null;
  }, 'old owned native HWND is destroyed before reopening');
  const hiddenSaved = await app.dbAction('snapshot');
  const hiddenNote = hiddenSaved.notes.find((note) => note.id === id);
  assert.equal(hiddenNote.visible, 0); assert.equal(hiddenNote.title, expected[0].title); assert.equal(hiddenNote.content_text, saved.contentText);
  const afterCloseActivation = await sentinel.selfActivate();
  const remainingLabels = labels.filter((item) => item !== label);
  const remainingMemory = await until(() => observeMemoryPolicy(null, true, remainingLabels), 'remaining notes inactive after active-window destruction', 5000);
  const remainingSnapshot = await nativeSnapshot(closedStatus, 9);
  assert.equal(remainingSnapshot.foregroundHwnd, sentinel.ready.hwnd);
  await invoke(rawControl, 'note_show', { id });
  const reopenedBodies = await until(() => bodyChecks(raw, [{ ...expected[0], doc: saved.doc, content_text: saved.contentText }], true), 'same-label recreation restores complete latest document');
  const reopenedStatus = await invoke(rawControl, 'validation_control', { action: 'status' });
  const reopenedWindow = reopenedStatus.windows.find((window) => window.label === label);
  assert(reopenedWindow?.visible);
  const current = { label, hwnd: Number(reopenedWindow.hwnd), generation: reopenedBodies[0].generation };
  const recreated = checkRecreatedSurface(previous, closedSnapshot, current);
  const reopenedNormal = await until(() => observeMemoryPolicy(label), 'recreated active window reaches Normal', 5000);
  const recreatedReady = reopenedNormal.trace.findLast((event) => event.event === 'note_surface_ready' && event.details.label === label);
  assert.equal(String(recreatedReady?.details.generation), String(current.generation));
  assert(reopenedNormal.focusAndMemory.find((item) => item.label === label).lastMemoryTarget.qpcTicks >= recreatedReady.qpcTicks);
  await grantSentinelReturn('recreated-native-blur', current.hwnd);
  const recreatedBlur = await sentinel.selfActivate();
  const recreatedLow = await until(async () => {
    const observed = await observeMemoryPolicy(null, true);
    return { ...observed, checked: checkNativeMemoryTransition(observed.focusAndMemory, label, false, recreatedBlur) };
  }, 'recreated same-label window responds to native blur with Low', 5000);
  const recreatedActivation = await sentinel.activateOwned(app.pid, current.hwnd);
  const recreatedNormal = await until(async () => {
    const observed = await observeMemoryPolicy(label);
    return { ...observed, checked: checkNativeMemoryTransition(observed.focusAndMemory, label, true, recreatedActivation) };
  }, 'recreated same-label window responds to native activation with Normal', 5000);
  const recreatedSnapshot = await nativeSnapshot(reopenedStatus);
  assert.equal(recreatedSnapshot.foregroundHwnd, current.hwnd); assert.equal(recreatedSnapshot.foregroundPid, app.pid);
  report.scenarios.push({ name: 'active-note-destroy-and-same-label-recreate', status: 'passed', previous, beforeClose, closedStatus, closedSnapshot,
    hiddenSaved: { id, title: hiddenNote.title, contentText: hiddenNote.content_text, visible: hiddenNote.visible },
    afterCloseActivation, remainingMemory, remainingSnapshot, current, recreated, reopenedBodies, reopenedNormal,
    recreatedBlur, recreatedLow, recreatedActivation, recreatedNormal, recreatedSnapshot,
    scope: 'Real note_hide flush/destroy and note_show recreation; generation must change, numeric HWND reuse is observed rather than forced' });
}
async function holdEdit(note) {
  const page = await app.page(`note-${note.id}`);
  await page.locator('.tiptap[contenteditable=true]').waitFor();
  await installProbe(page, { holdSave: true }); heldPages.push(page);
  const title = `Restore quit ${note.id} ${Date.now()}`;
  const body = `Owned restored note ${note.id}: latest title and full body must flush before normal quit. ${Date.now()}`;
  await edit(page, title, body);
  const checkpoint = await until(async () => {
    const entry = JSON.parse(await fs.readFile(path.join(app.data, 'drafts', `${note.id}.json`), 'utf8'));
    if (entry.draft.title !== title || entry.draft.text !== body) return null;
    return (await events(page)).some((e) => e.command === 'note_draft_put' && e.phase === 'native-success' && e.revision === entry.revision) ? entry : null;
  }, 'latest native draft checkpoint ACK');
  await until(async () => (await events(page)).some((e) => e.command === 'note_save' && e.phase === 'requested' && e.contentText === body), 'actual held main DB save');
  return { page, expected: { ...note, title, content_text: body }, checkpoint: { revision: checkpoint.revision, fingerprint: checkpoint.fingerprint }, events: await events(page) };
}
async function restartChecks(notes) {
  await app.start(); attached = true;
  const trace = await traceComplete(app.controlPage);
  const traceCheck = checkCompleteTrace(trace, notes);
  const bodies = await bodyChecks(app.browser, notes);
  checkBodyGenerations(bodies, trace);
  await app.quit(); attached = false;
  await verifyEndpointClosed();
  await until(() => app.child?.exitCode !== null, 'owned restart exit code');
  assert.equal(app.child.exitCode, 0);
  return { trace, traceCheck, bodies, exitCode: app.child?.exitCode ?? null };
}
async function tenNoteFlush() {
  const beforeStatus = await app.control('status');
  const notes = [];
  for (const note of expected) notes.push(await holdEdit(note));
  expectedAfter = notes.map((n) => n.expected);
  const before = await app.dbAction('snapshot');
  for (const note of expectedAfter) assert.notEqual(before.notes.find((n) => n.id === note.id).content_text, note.content_text);
  assert.equal(await invoke(app.controlPage, 'notes_toggle_all'), false);
  const hidden = await app.control('status');
  for (const prior of beforeStatus.windows.filter((w) => /^note-\d+$/.test(w.label))) {
    const current = hidden.windows.find((w) => w.label === prior.label);
    assert(current && current.hwnd === prior.hwnd && !current.visible);
  }
  const hiddenTrace = await until(async () => {
    const trace = await app.control('trace');
    const labels = expected.map((note) => `note-${note.id}`);
    checkMemoryPolicy(labels, labels.map((label) => ({ label, lastMemoryTarget: trace.findLast((event) => event.event === 'webview_memory_target' && event.details.label === label) })));
    return trace;
  }, 'latest successful hidden editor targets are Low', 5000);
  await app.control('quit');
  await until(async () => (await Promise.all(notes.map(({ page }) => page.evaluate(() => document.querySelector('[data-note-surface]')?.inert)))).every(Boolean), 'all ten received flush and froze');
  assert(app.alive(), 'Quit waits for all held saves');
  const pending = await Promise.all(notes.map(async (n) => ({ id: n.expected.id, checkpoint: n.checkpoint, events: await events(n.page) })));
  for (const page of heldPages) await releaseSaves(page);
  heldPages = [];
  await until(() => !app.alive(), 'normal exit after all ten save releases', 35000);
  await app.browser.close(); app.browser = null; app.pid = null; attached = false;
  await verifyEndpointClosed();
  await until(() => directChild.exitCode !== null, 'owned initial exit code');
  assert.equal(directChild.exitCode, 0);
  const saved = await app.dbAction('snapshot');
  for (const note of expectedAfter) {
    const actual = saved.notes.find((n) => n.id === note.id);
    assert.equal(actual.title, note.title); assert.equal(actual.content_text, note.content_text); assert.equal(actual.visible, 1);
  }
  const restart = await restartChecks(expectedAfter);
  report.scenarios.push({ name: 'ten-restored-hidden-editors-flush-on-normal-quit', status: 'passed', beforeStatus, hidden, hiddenTrace, pending, saved, initialExitCode: directChild.exitCode, restart });
}
async function transitionCancellation() {
  await app.start(); attached = true;
  const initialTrace = await app.control('trace');
  assert(!initialTrace.some((e) => e.event === 'restore_complete'), 'not_exercised: restoration finished before attachment');
  const note = await until(async () => {
    const trace = await app.control('trace');
    const ready = trace.find((e) => e.event === 'note_surface_ready');
    return ready ? expected.find((n) => `note-${n.id}` === ready.details.label) : null;
  }, 'first restored editor ready');
  const edited = await holdEdit(note);
  expectedAfter = expected.map((n) => n.id === note.id ? edited.expected : n);
  const beforeQuit = await app.control('trace');
  assert(!beforeQuit.some((e) => e.event === 'restore_complete') && beforeQuit.filter((e) => e.event === 'restore_create_end').length < 10,
    'not_exercised: restoration finished before transition trigger');
  const quitRequestedAt = Date.now();
  await app.control('quit');
  const cancelledTrace = await until(async () => {
    const trace = await app.control('trace'); return trace.some((e) => e.event === 'restore_cancelled') ? trace : null;
  }, 'startup queue reports transition cancellation', 5000);
  assert(app.alive(), 'Held dirty editor keeps transition observable');
  await sleep(120);
  const finalTrace = await app.control('trace');
  const concurrencyCheck = checkRestoreConcurrency(finalTrace, expected);
  const cancellationIndex = finalTrace.findIndex((e) => e.event === 'restore_cancelled');
  assert(!finalTrace.slice(cancellationIndex + 1).some((e) => e.event === 'restore_create_begin'), 'Queue creates nothing after cancellation');
  assert(!finalTrace.some((e) => ['restore_candidate_timeout', 'restore_candidate_fallback'].includes(e.event)));
  const pending = await events(edited.page);
  await releaseSaves(edited.page); heldPages = [];
  await until(() => !app.alive(), 'normal transition exit after save release', 35000);
  await until(() => app.child.exitCode !== null, 'owned transition exit code');
  const initialExitCode = app.child.exitCode;
  assert.equal(initialExitCode, 0);
  await app.browser.close(); app.browser = null; app.pid = null; attached = false;
  await verifyEndpointClosed();
  const saved = await app.dbAction('snapshot');
  for (const wanted of expectedAfter) {
    const actual = saved.notes.find((n) => n.id === wanted.id);
    assert.equal(actual.title, wanted.title); assert.equal(actual.content_text, wanted.content_text); assert.equal(actual.visible, 1);
  }
  const restart = await restartChecks(expectedAfter);
  report.scenarios.push({ name: 'quit-transition-cancels-pending-startup-restoration', status: 'passed', noteId: note.id, checkpoint: edited.checkpoint,
    initialTrace, beforeQuit, quitRequestedAt, cancelledTrace, finalTrace, concurrencyCheck, pending, saved, initialExitCode, restart });
}
try {
  await app.verifyConfiguration(); report.databaseBefore = await app.databaseHealth();
  assert(await endpointClosed(), 'Owned CDP port must be free before launch');
  await persist();
  if (config.mode === 'order-flush') { await passiveStartup(); await tenNoteFlush(); }
  else await transitionCancellation();
  const ownedPids = [...new Set([report.rawLaunch?.pid, ...report.launches.map((launch) => launch.pid)].filter(Boolean))];
  assert.equal(report.environmentChecks.length, ownedPids.length, 'Every owned app launch must record its actual environment contract');
  for (const pid of ownedPids) {
    const checks = report.environmentChecks.filter((check) => check.pid === pid);
    assert.equal(checks.length, 1); assert.equal(checks[0].key, RESTORE_OVERRIDE); assert.equal(checks[0].absent, true);
  }
  report.productionDefaultEnvironmentVerified = true;
  report.databaseAfter = await app.databaseHealth();
  report.status = report.scenarios.some((s) => s.status === 'failed') ? 'failed' : report.scenarios.some((s) => s.status === 'inconclusive') ? 'inconclusive' : 'passed';
} catch (error) {
  report.status = /not_exercised/.test(error.message) ? 'not_exercised' : /inconclusive/.test(error.message) ? 'inconclusive' : 'failed';
  report.error = { message: error.message, stack: error.stack };
  if (rawControl) report.failureTrace = await invoke(rawControl, 'validation_control', { action: 'trace' }).catch(() => null);
  else if (app.controlPage) report.failureTrace = await app.control('trace').catch(() => null);
} finally {
  await stopObserver().catch((error) => { report.status = 'failed'; report.cleanup.push({ observer: String(error) }); });
  if (sentinel) {
    try { report.sentinel = await sentinel.stop(); }
    catch (error) { report.status = 'failed'; report.cleanup.push({ sentinel: String(error) }); }
  }
  for (const page of heldPages) await releaseSaves(page).catch((error) => report.cleanup.push({ releaseSave: String(error) }));
  if (app.pid && app.alive()) {
    try {
      if (attached) await app.quit();
      else if (rawControl) {
        await invoke(rawControl, 'validation_control', { action: 'quit' }).catch((error) => {
          if (!/closed|disconnect|destroyed/i.test(String(error))) throw error;
        });
        await until(() => !app.alive(), 'raw failure normal cleanup', 35000); app.pid = null;
      }
      else throw new Error(`Owned PID ${app.pid} needs owner cleanup; no force termination attempted`);
      await verifyEndpointClosed();
      report.cleanup.push({ normalQuit: true });
    } catch (error) { report.status = 'failed'; report.cleanup.push({ error: String(error), ownedPid: app.pid }); }
  }
  raw?.disconnect(); await app.browser?.close().catch(() => {});
  report.observerRecords = observerRecords;
  report.observerExitCode = observerExit; report.observerStderr = observerError;
  report.finishedAt = new Date().toISOString();
  for (const file of [configFile, config.expectedNotes, path.join(config.profileRoot, 'performance-fixture.json'), path.join(config.profileRoot, 'window-observer.jsonl'),
    path.join(config.profileRoot, 'window-observer-control.txt'), path.join(config.profileRoot, 'process.log'), path.join(config.dataDir, 'logs/pebblenote.log'),
    path.join(config.profileRoot, 'owned-focus-sentinel/sentinel.jsonl')]) {
    try { await fs.copyFile(file, path.join(config.evidenceDir, path.basename(file)), 1); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  await persist();
}
console.log(JSON.stringify({ mode: config.mode, status: report.status, scenarios: report.scenarios.map((s) => ({ name: s.name, status: s.status })), error: report.error, cleanup: report.cleanup, evidence: config.evidenceDir }));
process.exitCode = report.status === 'passed' ? 0 : 1;
