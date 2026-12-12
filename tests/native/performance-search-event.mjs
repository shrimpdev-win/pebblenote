/** Visible native search with one event-backed await per input, without CDP polling.
 * An external native UI operator must establish real foreground/focus first.
 * Never launches, shows, focuses the app, changes clipboard, or sends global keys.
 */
import { connectRaw } from './cdp-raw.mjs';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const same = (a, b) => path.resolve(a.replace(/^\\\\\?\\/, '')).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, '')).toLowerCase();
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: values.length, min: sorted[0] ?? null, p50: sorted[Math.ceil(values.length * .5) - 1] ?? null,
    p95: sorted[Math.ceil(values.length * .95) - 1] ?? null, max: sorted.at(-1) ?? null };
};
const profile = config.profileRoot;
assert(config.rawCdpOnly === true, 'Explicit fresh raw-only configuration required');
assert(await readFile(path.join(profile, '.pebblenote-validation'), 'utf8') === 'PebbleNote native validation\n', 'Exact isolated marker required');
const instance = JSON.parse(await readFile(path.join(profile, 'instance.json'), 'utf8'));
assert(instance.observer === 'raw CDP from first connection; never Playwright/focus emulation', 'Process must have been launched raw-only');
const fixture = JSON.parse(await readFile(path.join(profile, 'performance-fixture.json'), 'utf8'));
assert(fixture.synthetic && fixture.clips === 10000 && fixture.notes === 10000 && same(fixture.profileRoot, profile), 'Untouched synthetic 10k fixture required');
const exeSha256 = sha(await readFile(config.exe));
assert(exeSha256 === config.expectedExeSha256 && instance.exeSha256 === exeSha256, 'Pinned executable mismatch');
const browser = await connectRaw(`http://127.0.0.1:${config.cdpPort}`);
let page;
for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
  if (await candidate.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === 'flyout').catch(() => false)) page = candidate;
}
assert(page, 'No actual flyout target');
const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
const status = () => invoke('validation_control', { action: 'status' });
const documentState = () => page.evaluate(() => ({ hasFocus: document.hasFocus(), hidden: document.hidden,
  visibilityState: document.visibilityState, activeElementId: document.activeElement?.id ?? null,
  activeElementRole: document.activeElement?.getAttribute('role') ?? null,
  searchValue: document.querySelector('input[role="combobox"]')?.value ?? null,
  busy: document.getElementById('clip-list')?.getAttribute('aria-busy') ?? null }));
const initialStatus = await status();
assert(initialStatus.pid === instance.pid && initialStatus.capturePaused && same(initialStatus.profileRoot, profile)
  && same(initialStatus.dataDir, config.dataDir), 'Native PID/profile/paused mismatch');
assert((await invoke('clips_stats')).total === 10000, 'Synthetic clip corpus was modified');
const initialDocument = await documentState();
const report = {
  schemaVersion: 1, recordedAt: new Date().toISOString(), runId: config.runId,
  phase: 'search-event', observer: 'Fresh raw CDP; one Runtime.evaluate awaitPromise per input waits for an in-page record-complete event; no condition polling, Playwright, or Emulation commands',
  build: { executable: config.exe, sha256: exeSha256, sourceManifest: config.sourceManifest,
    nativeValidationFeature: true, releaseOptimization: config.releaseOptimization },
  runner: { file: 'tests/native/performance-search-event.mjs', sha256: sha(await readFile(fileURLToPath(import.meta.url))),
    coreSha256: sha(await readFile(path.join(here, 'cdp-raw.mjs'))) },
  environment: { release: os.release(), version: os.version(), cpu: os.cpus()[0]?.model,
    logicalProcessors: os.cpus().length, physicalMemoryBytes: os.totalmem(), webviewUserAgent: await page.evaluate(() => navigator.userAgent) },
  isolation: { profileRoot: profile, dataDir: config.dataDir, capturePaused: true },
  fixture, initialStatus, initialDocument, samples: [], error: null,
  limitations: ['Two rAF is a frame-scheduling boundary, not photographed physical display timing.',
    'document.hasFocus and native visibility are recorded; OS foreground HWND requires separate native operator evidence.',
    'CDP Input.insertText is synthetic renderer input, not an OS keyboard latency measurement.',
    'The original fetch promise and decoded response are forwarded unchanged; observing response completion still adds a small JavaScript callback.',
    'One native run is not a distribution across machines, Windows versions, or OS cache states.'],
};
try {
  assert(initialStatus.windows.some((window) => window.label === 'flyout' && window.visible), 'Native operator must show flyout first');
  assert(initialDocument.hasFocus && !initialDocument.hidden && initialDocument.visibilityState === 'visible', 'Native operator must establish actual document focus; runner will not force focus');
  assert(initialDocument.searchValue === '' && initialDocument.busy === 'false' && initialDocument.activeElementRole === 'combobox', 'Native operator must leave the empty search input focused and initial list ready');
  await page.evaluate(() => {
    window.__nativeSearchEvent?.restore?.();
    const input = document.querySelector('input[role="combobox"]');
    const state = { records: [], input: null, sequence: 0 };
    window.__nativeSearchEvent = state;
    const onInput = () => { state.input = { query: input.value, at: performance.now(), documentHasFocus: document.hasFocus(),
      documentHidden: document.hidden, inputFocused: document.activeElement === input }; };
    input.addEventListener('input', onInput);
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
                const record = { sequence: ++state.sequence, query: args?.query?.query ?? '', rows: items.length, expectedFirstId,
                  listBusy: document.getElementById('clip-list')?.getAttribute('aria-busy'),
                  firstRowRendered: expectedFirstId === null ? document.querySelectorAll('#clip-list [role="option"]').length === 0 : Boolean(document.getElementById(`clip-${expectedFirstId}`)),
                  ipcMs: completed - started, dispatchToTwoRafMs: frame - started,
                  inputToTwoRafMs: inputSnapshot?.query === args?.query?.query ? frame - inputSnapshot.at : null,
                  inputDocumentHasFocus: inputSnapshot?.documentHasFocus ?? null, inputDocumentHidden: inputSnapshot?.documentHidden ?? null,
                  inputFocused: inputSnapshot?.inputFocused ?? null, completedDocumentHasFocus: document.hasFocus(), completedDocumentHidden: document.hidden };
                state.records.push(record);
                window.dispatchEvent(new CustomEvent('pebble-native-search-record', { detail: record }));
              }));
            }, () => {});
            return decoded;
          };
        }, () => {});
      }
      return result;
    };
  });
  for (let trial = 0; trial < 20; trial++) {
    const query = ['token009999', 'Project meeting', '회의', 'native-fixture category42'][trial % 4];
    const previous = await page.evaluate(() => {
      const input = document.querySelector('input[role="combobox"]');
      if (!document.hasFocus() || document.hidden || document.activeElement !== input) throw new Error('Real focus/visibility lost before search input');
      input.select(); // select within the already-focused input; never focus the app
      return window.__nativeSearchEvent.sequence;
    });
    await page.send('Input.insertText', { text: query });
    // One awaited Runtime.evaluate, resolved inside the page by the actual
    // two-rAF record-complete event. No CDP/read/RAF polling while waiting.
    const record = await page.evaluate(({ previous, query }) => {
      const matches = (record) => record.sequence > previous && record.query === query;
      const existing = window.__nativeSearchEvent.records.find(matches);
      if (existing) return existing;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { window.removeEventListener('pebble-native-search-record', listener); reject(new Error('Native search record event timeout')); }, 10000);
        const listener = (event) => {
          if (!matches(event.detail)) return;
          clearTimeout(timer);
          window.removeEventListener('pebble-native-search-record', listener);
          resolve(event.detail);
        };
        window.addEventListener('pebble-native-search-record', listener);
      });
    }, { previous, query });
    report.samples.push(record);
  }
} catch (error) { report.error = String(error?.stack ?? error); }
finally { await page.evaluate(() => window.__nativeSearchEvent?.restore?.()).catch(() => {}); }
report.finalStatus = await status();
report.finalDocument = await documentState();
report.nativeTrace = await invoke('validation_control', { action: 'trace' });
report.measurement = { metric: 'native_rendered_search_event', targetMs: 50,
  inputToTwoRaf: summary(report.samples.map((record) => record.inputToTwoRafMs).filter((value) => value !== null)),
  dispatchToTwoRaf: summary(report.samples.map((record) => record.dispatchToTwoRafMs)),
  ipc: summary(report.samples.map((record) => record.ipcMs)),
  ipcCompletionToTwoRaf: summary(report.samples.map((record) => record.dispatchToTwoRafMs - record.ipcMs)),
  expectedFirstRowObserved: report.samples.every((record) => record.firstRowRendered && record.listBusy === 'false'),
  focusObservedForEveryInputAndCompletion: report.samples.every((record) => record.inputDocumentHasFocus && record.inputFocused && !record.inputDocumentHidden && record.completedDocumentHasFocus && !record.completedDocumentHidden) };
const complete = report.error === null && report.samples.length === 20 && report.measurement.inputToTwoRaf.samples === 20
  && report.measurement.expectedFirstRowObserved && report.measurement.focusObservedForEveryInputAndCompletion
  && report.finalDocument.hasFocus && !report.finalDocument.hidden
  && report.finalStatus.windows.some((window) => window.label === 'flyout' && window.visible);
report.outcome = complete ? report.measurement.inputToTwoRaf.max <= 50 ? 'pass_for_recorded_event_fixture' : 'fail_for_recorded_event_fixture' : 'incomplete_or_focus_invalid';
const output = path.resolve(here, '../../docs/evidence', `ar11-native-${config.runId}-search-event.json`);
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output, outcome: report.outcome, measurement: report.measurement, initialDocument, finalDocument: report.finalDocument, error: report.error }, null, 2));
await browser.disconnect();
process.exit(complete ? 0 : 1);
