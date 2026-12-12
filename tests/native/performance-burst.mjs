/** Actual maximum-pixel blob_put + near-limit note_save IPC burst.
 * Requires an already-running, exclusively owned synthetic profile. No clipboard/UI input.
 */
import { connectPerformance } from './performance-raw-adapter.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const configFile = process.argv[2];
if (!configFile) throw new Error('Usage: node tests/native/performance-burst.mjs CONFIG.json');
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const same = (a, b) => path.resolve(a.replace(/^\\\\\?\\/, '')).toLowerCase() === path.resolve(b.replace(/^\\\\\?\\/, '')).toLowerCase();
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const config = JSON.parse(await readFile(configFile, 'utf8'));
const fixture = JSON.parse(await readFile(path.join(config.profileRoot, 'burst-fixture.json'), 'utf8'));
assert(fixture.synthetic && same(fixture.profileRoot, config.profileRoot), 'Burst fixture/profile mismatch');
assert(await readFile(path.join(config.profileRoot, '.pebblenote-validation'), 'utf8') === 'PebbleNote native validation\n', 'Missing exact isolation marker');
const exeBytes = await readFile(config.exe);
assert(hash(exeBytes) === config.expectedExeSha256, 'Pinned executable hash changed');
const images = [];
for (const image of fixture.images) {
  const relative = path.relative(config.profileRoot, image.file);
  assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Image must belong to isolated fixture');
  const bytes = await readFile(image.file);
  assert(hash(bytes) === image.sha256 && bytes.length === image.encodedBytes && bytes.length <= 50 * 1024 * 1024 && image.pixels === 32_000_000, 'Synthetic image boundary/hash mismatch');
  images.push({ ...image, base64: bytes.toString('base64') });
}
const browser = await connectPerformance(`http://127.0.0.1:${config.cdpPort}`);
let page;
for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
  if (await candidate.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === 'flyout').catch(() => false)) page = candidate;
}
assert(page, 'No actual native flyout target');
const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
const status = await invoke('validation_control', { action: 'status' });
assert(same(status.profileRoot, config.profileRoot) && same(status.dataDir, config.dataDir) && status.capturePaused && status.windowLabels.length === 1, 'Refusing different/visible-note/unpaused profile');
const samples = [];
let firstResolve, firstReject;
const firstSample = new Promise((resolve, reject) => { firstResolve = resolve; firstReject = reject; });
const sampler = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'performance-memory.ps1'), '-RootProcessId', String(status.pid), '-Samples', '120', '-IntervalMs', '500'], { windowsHide: true });
let stderr = '';
sampler.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
createInterface({ input: sampler.stdout }).on('line', (line) => {
  try { const sample = JSON.parse(line.replace(/^\uFEFF/, '')); samples.push(sample); firstResolve(sample); }
  catch (error) { firstReject(error); }
});
const sampling = new Promise((resolve, reject) => {
  sampler.once('error', (error) => { firstReject(error); reject(error); });
  sampler.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Sampler exit ${code}: ${stderr}`)));
});
await firstSample;
const burst = await page.evaluate(async ({ images, noteId, maxDocumentBytes }) => {
  const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
  const startedEpochMs = Date.now();
  const started = performance.now();
  const emptyDoc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }] };
  const body = 'x'.repeat(maxDocumentBytes - JSON.stringify(emptyDoc).length);
  emptyDoc.content[0].content[0].text = body;
  const doc = JSON.stringify(emptyDoc);
  const timed = async (command, args, index) => {
    const begin = performance.now();
    try { return { command, index, reply: await invoke(command, args), completedAtMs: performance.now() - started, startedAtMs: begin - started }; }
    catch (error) { return { command, index, error: String(error), completedAtMs: performance.now() - started, startedAtMs: begin - started }; }
  };
  const payloads = images.map((image) => Uint8Array.from(atob(image.base64), (c) => c.charCodeAt(0)));
  // Submit two real raw-byte upload IPCs and one real document-save IPC before
  // awaiting any of them. The backend's storage mutex can serialize the work.
  const operations = await Promise.all([
    ...payloads.map((bytes, index) => timed('blob_put', bytes, index)),
    timed('note_save', { id: noteId, title: 'AR11 synthetic near-limit document', doc, contentText: body, contentMd: body, blobHashes: [] }, 0),
  ]);
  for (const operation of operations) operation.elapsedMs = operation.completedAtMs - operation.startedAtMs;
  const completedEpochMs = Date.now();
  const saved = await invoke('note_get', { id: noteId });
  return { startedEpochMs, completedEpochMs, elapsedMs: performance.now() - started, operations,
    document: { docUtf8Bytes: doc.length, contentTextUtf8Bytes: body.length, contentMarkdownUtf8Bytes: body.length,
      persistedExact: saved.doc === doc && saved.contentText === body && saved.contentMd === body,
      savedTitle: saved.title, visible: saved.visible },
  };
}, { images, noteId: fixture.noteId, maxDocumentBytes: fixture.documentMaxBytes });
await sampling;
const report = {
  schemaVersion: 1, recordedAt: new Date().toISOString(), runId: config.runId,
  build: { executable: config.exe, sha256: hash(exeBytes), bytes: exeBytes.length, sourceManifest: config.sourceManifest, nativeValidationFeature: true, releaseOptimization: config.releaseOptimization },
  isolation: { profileRoot: config.profileRoot, dataDir: config.dataDir, capturePaused: true, noClipboardAccess: true },
  runner: { sha256: hash(await readFile(fileURLToPath(import.meta.url))), memoryHelperSha256: hash(await readFile(path.join(here, 'performance-memory.ps1'))),
    observer: 'raw CDP only; no Playwright or focus emulation', cdpCoreSha256: hash(await readFile(path.join(here, 'cdp-raw.mjs'))) },
  fixture, initialStatus: status, burst,
  imageHashesMatch: burst.operations.filter((operation) => operation.command === 'blob_put').every((operation) => operation.reply?.hash === fixture.images[operation.index].pixelHash),
  memory: { definition: 'Sum of WorkingSet64 for the root and all descendants; shared mapped pages counted per process. Private working set and private commit separately recorded. Same process scope as idle/ten-note measurements.',
    samplingRequestedIntervalMs: 500, complete: samples.length === 120 && samples.every((sample) => sample.missingPids.length === 0),
    burstCoveredBySampling: samples[0]?.epochMs <= burst.startedEpochMs && samples.at(-1)?.epochMs >= burst.completedEpochMs,
    observedPeakWorkingSetBytes: Math.max(...samples.map((sample) => sample.workingSetBytes)),
    observedPeakPrivateWorkingSetBytes: samples.every((sample) => sample.privateWorkingSetBytes !== null) ? Math.max(...samples.map((sample) => sample.privateWorkingSetBytes)) : null,
    observedPeakPrivateCommitBytes: Math.max(...samples.map((sample) => sample.privateCommitBytes)), samples },
  finalStatus: await invoke('validation_control', { action: 'status' }),
  limitations: [
    'IPC burst only, not clipboard listener/coalescing/ingest latency or two confirmed parallel decoders. blob_put and note_save hold the common storage mutex, so concurrent submission can serialize.',
    'Images hit the 32 MP decoded-output limit, not the 50 MiB encoded-input limit. Compressed synthetic rows are deliberately much smaller.',
    'Discrete memory samples may miss instantaneous peaks. Sampler durations and raw timestamps are preserved. This load measurement is not evaluated against the separate idle/ten-note thresholds.',
    'Document is saved through the real backend command from the hidden flyout; it does not measure rendering a 4 MiB document in a visible editor.',
  ],
};
const output = path.join(root, 'docs/evidence', `ar11-native-${config.runId}-burst.json`);
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ output, burst: report.burst, imageHashesMatch: report.imageHashesMatch,
  memory: { complete: report.memory.complete, burstCoveredBySampling: report.memory.burstCoveredBySampling,
    observedPeakWorkingSetBytes: report.memory.observedPeakWorkingSetBytes, observedPeakPrivateWorkingSetBytes: report.memory.observedPeakPrivateWorkingSetBytes,
    observedPeakPrivateCommitBytes: report.memory.observedPeakPrivateCommitBytes } }, null, 2));
process.exit(0);
