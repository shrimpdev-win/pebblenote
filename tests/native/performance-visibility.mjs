/** Functional hide/show/search regression on the exclusively owned synthetic native profile. */
import { connectPerformance } from './performance-raw-adapter.mjs';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const fixture = JSON.parse(await readFile(path.join(config.profileRoot, 'performance-fixture.json'), 'utf8'));
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const same = (a, b) => path.resolve(a.replace(/^\\\\\?\\/, '')).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, '')).toLowerCase();
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
assert(fixture.synthetic && fixture.clips === 10000 && same(fixture.profileRoot, config.profileRoot), 'Requires isolated 10k fixture');
assert(await readFile(path.join(config.profileRoot, '.pebblenote-validation'), 'utf8') === 'PebbleNote native validation\n', 'Missing isolation marker');
const exeSha = sha(await readFile(config.exe));
assert(exeSha === config.expectedExeSha256, 'Pinned executable changed');
const browser = await connectPerformance(`http://127.0.0.1:${config.cdpPort}`);
let page;
for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
  if (await candidate.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === 'flyout').catch(() => false)) page = candidate;
}
assert(page, 'No native flyout');
const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
const control = (action) => invoke('validation_control', { action });
const initialStatus = await control('status');
assert(initialStatus.capturePaused && same(initialStatus.profileRoot, config.profileRoot) && same(initialStatus.dataDir, config.dataDir), 'Wrong/unpaused native profile');
const rows = (query = '', limit = 2) => invoke('clips_list', { query: { query, tab: 'all', offset: 0, limit } });
const visibility = async () => {
  const status = await control('status');
  const document = await page.evaluate(() => ({ hidden: window.document.hidden, visibilityState: window.document.visibilityState }));
  return { nativeVisible: status.windows.find((window) => window.label === 'flyout')?.visible, ...document };
};
const awaitVisibility = async (visible) => {
  const start = Date.now();
  let result;
  do {
    result = await visibility();
    if (result.nativeVisible === visible && result.hidden === !visible && result.visibilityState === (visible ? 'visible' : 'hidden')) return result;
    await pause(25);
  } while (Date.now() - start < 5000);
  throw new Error(`Visibility mismatch after ${visible ? 'show' : 'hide'}: ${JSON.stringify(result)}`);
};
const awaitFirstRow = async (expectedId) => {
  await page.waitForFunction((id) => {
    const list = document.getElementById('clip-list');
    return list?.getAttribute('aria-busy') === 'false' && list.querySelector('[role="option"]')?.id === `clip-${id}`;
  }, expectedId, { timeout: 10000 });
};
const report = { schemaVersion: 1, recordedAt: new Date().toISOString(), runId: config.runId,
  build: { executable: config.exe, sha256: exeSha, sourceManifest: config.sourceManifest },
  runnerSha256: sha(await readFile(fileURLToPath(import.meta.url))), fixture, initialStatus,
  observer: 'raw CDP only, no Playwright or focus emulation',
  scope: 'Actual native 20 hide/show cycles + search correctness; no clipboard access. Functional polling is not search latency measurement.', cycles: [], latestList: null, error: null };
try {
  for (let trial = 0; trial < 20; trial++) {
    const query = ['token009999', 'Project meeting', '회의', 'native-fixture category42'][trial % 4];
    await invoke('flyout_hide');
    const hidden = await awaitVisibility(false);
    await control('show_flyout');
    const shown = await awaitVisibility(true);
    await page.waitForFunction(() => document.querySelector('input[role="combobox"]')?.value === ''
      && document.getElementById('clip-list')?.getAttribute('aria-busy') === 'false', {}, { timeout: 10000 });
    const expected = await rows(query);
    assert(expected.length > 0, 'Synthetic query unexpectedly empty');
    await page.locator('input[role="combobox"]').fill(query);
    await awaitFirstRow(expected[0].id);
    report.cycles.push({ trial, query, hidden, shown, expectedFirstId: expected[0].id, firstRowMatches: true });
  }
  // Perform this only AFTER the untouched 10k performance runs. Delete exactly
  // one known synthetic record while hidden, then verify the shown list refetches.
  const before = await rows();
  assert(before.length === 2 && before.every((clip) => clip.sourceExe === 'native-fixture.exe'), 'Refusing to alter non-fixture clips');
  const countBefore = (await invoke('clips_stats')).total;
  assert(countBefore === 10000, 'Synthetic corpus has already changed');
  await invoke('flyout_hide');
  const hidden = await awaitVisibility(false);
  const deleted = await invoke('clip_delete', { ids: [before[0].id] });
  assert(deleted === 1, 'Expected one synthetic deletion');
  await control('show_flyout');
  const shown = await awaitVisibility(true);
  await awaitFirstRow(before[1].id);
  const oldRowAbsent = await page.locator(`#clip-${before[0].id}`).count() === 0;
  const countAfter = (await invoke('clips_stats')).total;
  assert(oldRowAbsent && countAfter === 9999, 'Shown list did not reflect the hidden-state change');
  report.latestList = { hidden, shown, deletedId: before[0].id, expectedFirstId: before[1].id, countBefore, countAfter, oldRowAbsent, firstRowMatches: true };
} catch (error) { report.error = String(error?.stack ?? error); }
report.finalStatus = await control('status');
report.finalDocumentVisibility = await visibility();
report.nativeTrace = await control('trace');
report.outcome = report.error === null && report.cycles.length === 20 && report.latestList?.firstRowMatches ? 'pass_functional_regression' : 'fail';
const output = path.join(root, 'docs/evidence', `ar11-native-${config.runId}-visibility.json`);
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output, outcome: report.outcome, cycles: report.cycles.length, latestList: report.latestList, error: report.error }, null, 2));
process.exit(report.outcome === 'fail' ? 1 : 0);
