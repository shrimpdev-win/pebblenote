/** Actual Tauri/WebView2 measurements. This runner never launches/quits the application,
 * writes the OS clipboard, sends global keys, or changes the user's existing profile.
 * The root native launcher owns those operations and schedules GUI access exclusively.
 * Usage: node tests/native/performance.mjs --config <isolated-config.json> --phase memory
 */
import { connectPerformance } from './performance-raw-adapter.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const options = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, i, args) => {
  if (value.startsWith('--')) pairs.push([value.slice(2), args[i + 1]]);
  return pairs;
}, []));
const phase = options.phase ?? 'inspect';
if (!options.config || !['inspect', 'memory', 'ipc', 'search', 'trace'].includes(phase)) {
  console.error('Usage: node tests/native/performance.mjs --config <file> --phase inspect|memory|ipc|search|trace [--memory-kind idle|ten-notes]');
  process.exit(2);
}

function assert(condition, message) { if (!condition) throw new Error(message); }
function nativePath(value) {
  const text = typeof value === 'string' ? value : value?.Windows ? String.fromCharCode(...value.Windows) : String(value);
  // Rust canonicalize() returns the extended Windows prefix; compare the same path,
  // while retaining the original native value in evidence.
  return text.startsWith('\\\\?\\UNC\\') ? `\\\\${text.slice(8)}` : text.startsWith('\\\\?\\') ? text.slice(4) : text;
}
function samePath(a, b) { return path.resolve(nativePath(a)).toLowerCase() === path.resolve(nativePath(b)).toLowerCase(); }
function within(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? null;
}
function summarize(values) {
  if (!values.length) return { samples: 0, min: null, p50: null, p95: null, max: null };
  return { samples: values.length, min: Math.min(...values), p50: percentile(values, .5), p95: percentile(values, .95), max: Math.max(...values) };
}
function elapsedQpc(begin, end) {
  if (!begin?.qpcTicks || !end?.qpcTicks || !begin.qpcFrequency || String(begin.qpcFrequency) !== String(end.qpcFrequency)) return null;
  return Number(BigInt(end.qpcTicks) - BigInt(begin.qpcTicks)) * 1000 / Number(begin.qpcFrequency);
}
function precedes(begin, end) { const elapsed = elapsedQpc(begin, end); return elapsed !== null && elapsed >= 0; }
async function hashFile(file) { return createHash('sha256').update(await readFile(file)).digest('hex'); }
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function powershellMemory(pid, samples, intervalMs) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'performance-memory.ps1'), '-RootProcessId', String(pid), '-Samples', String(samples), '-IntervalMs', String(intervalMs)], { windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== 0) return reject(new Error(`memory sampler failed (${code}): ${stderr}`));
      try { resolve(stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line.replace(/^\uFEFF/, '')))); }
      catch (error) { reject(new Error(`memory sampler JSON: ${error.message}`)); }
    });
  });
}

async function main() {
  const config = JSON.parse(await readFile(path.resolve(options.config), 'utf8'));
  for (const key of ['exe', 'profileRoot', 'dataDir', 'cdpPort']) assert(config[key], `missing config.${key}`);
  const profile = path.resolve(config.profileRoot);
  assert(within(profile, config.dataDir), 'dataDir must be inside the isolated profile');
  assert((await readFile(path.join(profile, '.pebblenote-validation'), 'utf8')).trim() === 'PebbleNote native validation', 'missing validation marker');
  let fixture = null;
  try { fixture = JSON.parse(await readFile(path.join(profile, 'performance-fixture.json'), 'utf8')); } catch { /* inspect/trace can use another agent's isolated fixture */ }
  if (fixture) assert(fixture.synthetic === true && samePath(fixture.profileRoot, profile), 'fixture/profile identity mismatch');
  const browser = await connectPerformance(`http://127.0.0.1:${Number(config.cdpPort)}`);
  let page;
  for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
    try {
      if (await candidate.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === 'flyout')) { page = candidate; break; }
    } catch { /* a still-initializing native target */ }
  }
  assert(page, 'no actual Tauri flyout WebView2 target');
  const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  const control = (action) => invoke('validation_control', { action });
  let [status, appInfo] = await Promise.all([control('status'), invoke('app_info')]);
  assert(samePath(appInfo.dataDir, config.dataDir) && samePath(status.dataDir, config.dataDir), 'refusing a different/production profile');
  assert(samePath(status.profileRoot, profile), 'native harness did not confirm isolated profile');
  assert(status.pid > 0, 'missing native root process ID');
  assert(status.capturePaused === true, 'performance inspection requires bootstrap capture to remain paused');
  const readinessStart = Date.now();
  if (phase === 'memory' && (options['memory-kind'] === 'ten-notes' || fixture?.visibleNotes === 10)) {
    // Launch status can arrive while restore_all is still creating notes. Start
    // the fixed settle interval promptly once all ten real windows are present.
    // Node polling works even when the hidden flyout stops animation frames.
    while (status.windows.filter((window) => /^note-\d+$/.test(window.label) && window.visible).length !== 10) {
      assert(Date.now() - readinessStart < 15000, 'ten restored windows did not become ready');
      await pause(100);
      status = await control('status');
    }
  }
  const readinessWaitMs = Date.now() - readinessStart;
  let head = null, dirty = null;
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
    dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).filter(Boolean);
  } catch { /* preserve missing source metadata explicitly */ }
  const report = {
    schemaVersion: 1, phase, recordedAt: new Date().toISOString(), runId: config.runId ?? path.basename(profile),
    environment: { platform: os.platform(), release: os.release(), version: os.version(), arch: os.arch(), cpu: os.cpus()[0]?.model, logicalProcessors: os.cpus().length, physicalMemoryBytes: os.totalmem(), node: process.version, webviewUserAgent: await page.evaluate(() => navigator.userAgent) },
    build: { executable: path.resolve(config.exe), sha256: await hashFile(config.exe), head, dirty, worktreeMetadataScope: 'HEAD/dirty are observed at measurement time, not a guarantee of binary build inputs; use an explicit build source manifest when supplied.', buildNotes: config.buildNotes ?? null, nativeValidationFeature: true, releaseOptimization: config.releaseOptimization ?? 'must be recorded by launcher', cdpAttached: true, sourceManifest: config.sourceManifest ?? null },
    isolation: { profileRoot: profile, dataDir: config.dataDir, marker: '.pebblenote-validation', capturePaused: status.capturePaused },
    runner: { file: 'tests/native/performance.mjs', sha256: await hashFile(fileURLToPath(import.meta.url)), memoryHelperSha256: await hashFile(path.join(here, 'performance-memory.ps1')),
      observer: 'raw CDP only; Runtime.enable/evaluate and visible-search Input commands; no Playwright or Emulation commands',
      cdpCoreSha256: await hashFile(path.join(here, 'cdp-raw.mjs')), adapterSha256: await hashFile(path.join(here, 'performance-raw-adapter.mjs')) },
    fixture, initialStatus: status, readinessWaitMs, measurements: [],
    limitations: ['Actual instrumented Tauri/WebView2 processes with CDP attached; measurement overhead is included.', 'No OS disk cache purge or login/session restart is performed.', 'Direct command timing is not a replacement for global-shortcut, clipboard-change, or compositor/pixel timing.'],
  };

  if (phase === 'memory') {
    const kind = options['memory-kind'] ?? (fixture?.visibleNotes === 10 ? 'ten-notes' : 'idle');
    assert(['idle', 'ten-notes'].includes(kind), 'invalid memory kind');
    const noteWindows = status.windows.filter((window) => /^note-\d+$/.test(window.label));
    if (kind === 'idle') {
      assert(noteWindows.length === 0 && status.windows.every((window) => !window.visible), 'idle requires zero note windows and all app windows hidden');
    } else assert(noteWindows.length === 10 && noteWindows.every((window) => window.visible), 'ten-notes requires exactly ten visible note windows');
    const settleMs = Number(options['settle-ms'] ?? 15000);
    assert(settleMs >= 0 && settleMs <= 60000, 'settle-ms outside 0..60000');
    await pause(settleMs);
    const samples = await powershellMemory(status.pid, Number(options.samples ?? 30), Number(options['interval-ms'] ?? 1000));
    const complete = samples.every((sample) => sample.missingPids.length === 0 && sample.processes.some((process) => /msedgewebview2/i.test(process.name)));
    const targetBytes = kind === 'idle' ? 120_000_000 : 400_000_000;
    const workingSet = summarize(samples.map((sample) => sample.workingSetBytes));
    report.measurements.push({ metric: kind === 'idle' ? 'idle_total_process_working_set' : 'ten_notes_total_process_working_set', unit: 'bytes', targetBytes, decimalMegabytes: true, settleMs, complete,
      outcome: complete ? (workingSet.max <= targetBytes ? 'pass_for_recorded_fixture' : 'fail_for_recorded_fixture') : 'incomplete',
      definition: 'Sum of WorkingSet64 for root PID and every descendant, including WebView2 browser/renderer/GPU/utility processes. Shared resident pages are counted once per process mapping, not globally deduplicated. This conservative RSS envelope differs from private working set and private committed bytes.',
      workingSet, privateCommit: summarize(samples.map((sample) => sample.privateCommitBytes)), privateWorkingSet: samples.every((sample) => sample.privateWorkingSetBytes !== null) ? summarize(samples.map((sample) => sample.privateWorkingSetBytes)) : null, samples });
  }

  if (phase === 'ipc') {
    assert(fixture?.clips === 10000 && fixture?.notes === 10000, 'IPC corpus requires the 10,000-clip/10,000-note fixture');
    const stats = await invoke('clips_stats');
    assert(stats.total === 10000, 'native clip count differs from fixture');
    for (const query of ['token009999', 'Project meeting', '회의', 'native-fixture category42']) {
      for (const command of ['clips_list', 'notes_page']) {
        const args = command === 'clips_list' ? { query: { query, tab: 'all', offset: 0, limit: 51 } } : { filter: 'all', query, sort: 'updated', offset: 0, limit: 50 };
        const samples = await page.evaluate(async ({ command, args }) => {
          const results = [];
          for (let i = 0; i < 35; i++) {
            const start = performance.now();
            const reply = await window.__TAURI_INTERNALS__.invoke(command, args);
            const elapsedMs = performance.now() - start;
            if (i >= 5) results.push({ elapsedMs, rows: Array.isArray(reply) ? reply.length : reply.items.length });
          }
          return results;
        }, { command, args });
        report.measurements.push({ metric: 'native_ipc_roundtrip', command, query, args, unit: 'ms', summary: summarize(samples.map((sample) => sample.elapsedMs)), samples, outcome: 'diagnostic_only', targetReferenceMs: 50, scope: 'Real WebView2 -> Tauri IPC -> SQLite -> response, excludes search debounce and render. Clips request includes the UI continuation probe (50 + 1 rows).' });
      }
    }
  }

  if (phase === 'search') {
    assert(fixture?.clips === 10000, 'rendered search requires the 10,000-clip fixture');
    assert(status.windows.some((window) => window.label === 'flyout' && window.visible), 'root must show flyout and assign exclusive GUI access before search');
    await page.locator('#clip-list[aria-busy="false"]').waitFor();
    await page.evaluate(() => {
      window.__nativePerformance?.restore?.();
      const records = [];
      const state = { records, input: null, sequence: 0 };
      window.__nativePerformance = state;
      const input = document.querySelector('input[role="combobox"]');
      const onInput = () => { state.input = { query: input.value, at: performance.now() }; };
      input.addEventListener('input', onInput);
      // Tauri defines invoke as non-writable. Observe its actual custom-protocol
      // fetch and JSON completion without replacing commands or response bodies.
      const original = window.fetch;
      state.restore = () => { window.fetch = original; input.removeEventListener('input', onInput); };
      window.fetch = (resource, options) => {
        const started = performance.now();
        const inputSnapshot = state.input;
        const result = original.call(window, resource, options);
        const url = new URL(typeof resource === 'string' ? resource : resource.url ?? String(resource), location.href);
        if (url.hostname === 'ipc.localhost' && decodeURIComponent(url.pathname) === '/clips_list') {
          const args = typeof options?.body === 'string' ? JSON.parse(options.body) : null;
          result.then((response) => {
            const json = response.json;
            response.json = function (...jsonArgs) {
              const decoded = json.apply(this, jsonArgs);
              decoded.then((items) => {
                const completed = performance.now();
                requestAnimationFrame(() => requestAnimationFrame(() => {
                  const frame = performance.now();
                  const expectedFirstId = items[0]?.id ?? null;
                  const listBusy = document.getElementById('clip-list')?.getAttribute('aria-busy');
                  const firstRowRendered = expectedFirstId === null ? document.querySelectorAll('#clip-list [role="option"]').length === 0 : Boolean(document.getElementById(`clip-${expectedFirstId}`));
                  records.push({ sequence: ++state.sequence, query: args?.query?.query ?? '', rows: items.length, expectedFirstId, listBusy, firstRowRendered, ipcMs: completed - started, dispatchToTwoRafMs: frame - started, inputToTwoRafMs: inputSnapshot?.query === args?.query?.query ? frame - inputSnapshot.at : null });
                }));
              }, () => {});
              return decoded;
            };
          }, () => {});
        }
        return result;
      };
    });
    const input = page.locator('input[role="combobox"]');
    const samples = [];
    try { for (let i = 0; i < 20; i++) {
      const query = ['token009999', 'Project meeting', '회의', 'native-fixture category42'][i % 4];
      const previous = await page.evaluate(() => window.__nativePerformance.sequence);
      await input.fill(query);
      await page.waitForFunction(({ previous, query }) => window.__nativePerformance.records.some((record) => record.sequence > previous && record.query === query), { previous, query }, { timeout: 10000 });
      const record = await page.evaluate(({ previous, query }) => window.__nativePerformance.records.find((record) => record.sequence > previous && record.query === query), { previous, query });
      samples.push(record);
    } } finally { await page.evaluate(() => window.__nativePerformance.restore()); }
    report.measurements.push({ metric: 'native_rendered_search', unit: 'ms', targetReferenceMs: 50, samples,
      expectedFirstRowObserved: samples.every((sample) => sample.firstRowRendered && sample.listBusy === 'false'),
      dispatchToTwoRaf: summarize(samples.map((sample) => sample.dispatchToTwoRafMs)), inputToTwoRaf: summarize(samples.map((sample) => sample.inputToTwoRafMs).filter((value) => value !== null)),
      outcome: 'recorded_with_explicit_boundaries', scope: 'Actual visible WebView2 input -> configured debounce -> real IPC custom-protocol fetch/JSON completion -> two animation frames. The observer forwards the original fetch promise and decoded data unchanged. Two rAF is a frame-scheduling boundary, not a photographed physical display presentation timestamp. Debounce is included only in inputToTwoRaf.' });
  }

  if (phase === 'trace') {
    const nativeTrace = await control('trace');
    const events = Array.isArray(nativeTrace) ? nativeTrace : nativeTrace.events;
    assert(Array.isArray(events), 'unexpected native trace shape');
    let external = [];
    if (config.externalTraceFile) {
      assert(within(profile, config.externalTraceFile), 'external trace must belong to the isolated profile');
      external = (await readFile(config.externalTraceFile, 'utf8')).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    }
    report.nativeTrace = nativeTrace;
    report.externalTrace = external;
    const name = (event) => event.event ?? event.name;
    const first = (event) => events.find((entry) => name(entry) === event);
    const processEntry = first('process_entry'), trayReady = first('tray_ready');
    report.measurements.push({ metric: 'process_entry_to_tray_registration', elapsedMs: elapsedQpc(processEntry, trayReady), targetReferenceMs: 2000, outcome: 'diagnostic_only', scope: 'Process-entry trace -> TrayIcon build success; excludes login/autostart scheduling and Explorer pixel presentation.' });
    for (const event of events.filter((entry) => name(entry) === 'flyout_visible')) {
      const preceding = events.filter((entry) => name(entry) === 'flyout_show_begin' && precedes(entry, event)).at(-1);
      report.measurements.push({ metric: 'flyout_show_call_to_completion', elapsedMs: elapsedQpc(preceding, event), nativeVisible: event.details?.visible ?? null, targetReferenceMs: 100, outcome: 'diagnostic_only', scope: 'Direct native show begin -> show/focus/emit completion marker; native visibility is separately recorded only when checked by this build. Not global shortcut or first painted frame.' });
    }
    for (const start of external) {
      if (name(start) === 'clipboard_written') {
        const end = events.find((event) => name(event) === 'ingest_db_commit' && Number(event.details?.id ?? event.details?.clipId ?? event.details?.clipid ?? event.clipId ?? event.clipid) === Number(start.clipId) && precedes(start, event));
        const elapsedMs = elapsedQpc(start, end);
        report.measurements.push({ metric: 'clipboard_change_to_db_commit', fixture: start.fixture, trial: start.trial, elapsedMs, targetMs: 200, outcome: elapsedMs === null ? 'incomplete' : elapsedMs <= 200 ? 'pass_for_recorded_fixture' : 'fail_for_recorded_fixture', scope: 'Independent synthetic clipboard writer timestamp -> real ingest SQLite upsert/commit trace. Includes native listener/coalescing/queue.' });
      } else if (name(start) === 'hotkey_sent') {
        const end = events.find((event) => name(event) === 'flyout_visible' && precedes(start, event));
        const elapsedMs = elapsedQpc(start, end);
        const visibilityChecked = end?.details?.visible === true;
        report.measurements.push({ metric: 'global_hotkey_to_native_show_completion', trial: start.trial, elapsedMs, nativeVisible: end?.details?.visible ?? null, targetMs: 100, outcome: elapsedMs === null ? 'incomplete' : !visibilityChecked ? 'diagnostic_only' : elapsedMs <= 100 ? 'pass_native_visibility_only' : 'fail_for_recorded_fixture', scope: 'Independent SendInput timestamp -> real shortcut handler -> native show/focus/emit completion; native visibility is separately recorded only when checked by this build. Physical paint remains separate.' });
      }
    }
    report.measurements.push({ metric: 'login_to_tray_display', targetMs: 2000, outcome: 'not_measured', reason: 'No login/session restart and Explorer tray presentation trace supplied.' });
  }
  report.finalStatus = await control('status');
  // Read after the timed phase, so this diagnostic cannot drive activity during
  // the memory sampling interval. HWND visibility and document visibility differ.
  report.finalFlyoutDocumentVisibility = await page.evaluate(() => ({
    visibilityState: document.visibilityState, hidden: document.hidden,
  }));
  const policyTrace = await control('trace');
  const policyEvents = (Array.isArray(policyTrace) ? policyTrace : policyTrace.events) ?? [];
  report.webviewMemoryPolicy = {
    source: 'Actual native ICoreWebView2_19 SetMemoryUsageTargetLevel call results; absent on the baseline build',
    events: policyEvents.filter((event) => (event.event ?? event.name) === 'webview_memory_target'),
  };
  const filename = options.output ? path.resolve(options.output) : path.join(root, 'docs/evidence', `ar11-native-${report.runId}-${phase}.json`);
  assert(within(path.join(root, 'docs/evidence'), filename), 'performance evidence must be under docs/evidence');
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ output: filename, phase, metrics: report.measurements.map(({ metric, outcome, workingSet, summary, elapsedMs }) => ({ metric, outcome, workingSet, summary, elapsedMs })) }, null, 2));
  // Exiting disconnects our CDP client. Browser.close() is deliberately not used: the
  // launcher owns native lifetime and the other agents may need the same WebViews next.
}

main().then(() => process.exit(0), (error) => { console.error(error.stack ?? error); process.exit(1); });
