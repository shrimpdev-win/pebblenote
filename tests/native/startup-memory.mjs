// Opt-in launcher instrumentation. Never launches, terminates or mutates the app.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));

export function startupMemoryOptions(value) {
  if (value === undefined || value === false) return null;
  if (value !== true && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error('startupMemory must be false, true or an options object');
  const samples = value === true ? 60 : value.samples ?? 60;
  const intervalMs = value === true ? 1000 : value.intervalMs ?? 1000;
  if (!Number.isInteger(samples) || samples < 1 || samples > 120) throw new Error('startupMemory.samples must be an integer in 1..120');
  if (!Number.isInteger(intervalMs) || intervalMs < 250 || intervalMs > 10000) throw new Error('startupMemory.intervalMs must be an integer in 250..10000');
  return { samples, intervalMs };
}

// PRD-0.2 D-2/B-11: resident memory is the steady window (mean of the last 10 samples) of the
// summed private working set and private commit; the working-set maximum is reported as well.
const STEADY_SAMPLES = 10;
const RESIDENT_TARGETS = {
  idle: { privateWorkingSetBytes: 60_000_000, privateCommitBytes: 140_000_000 },
  'ten-notes': { privateWorkingSetBytes: 160_000_000, privateCommitBytes: 450_000_000 },
};

function memorySeries(samples, key) {
  const values = samples.map((sample) => sample[key]);
  if (!values.length || !values.every(Number.isFinite)) return null;
  const max = Math.max(...values);
  const steady = values.slice(-STEADY_SAMPLES);
  return { maxBytes: max, maxSample: values.indexOf(max), steadyMeanBytes: Math.round(steady.reduce((sum, value) => sum + value, 0) / steady.length), steadySamples: steady.length };
}

export function residentMemory(samples, fixtureKind, complete) {
  const workingSet = memorySeries(samples, 'workingSetBytes');
  const privateWorkingSet = memorySeries(samples, 'privateWorkingSetBytes');
  const privateCommit = memorySeries(samples, 'privateCommitBytes');
  const webview = samples.map((sample) => (sample.processes ?? []).filter((process) => /msedgewebview2/i.test(process.name)).length);
  const targets = RESIDENT_TARGETS[fixtureKind] ?? null;
  const outcome = !targets || !privateWorkingSet || !privateCommit ? 'not_judged' : !complete ? 'incomplete'
    : privateWorkingSet.steadyMeanBytes <= targets.privateWorkingSetBytes && privateCommit.steadyMeanBytes <= targets.privateCommitBytes
      ? 'pass_for_recorded_startup_fixture' : 'fail_for_recorded_startup_fixture';
  return { workingSet, privateWorkingSet, privateCommit,
    webview2Processes: { max: webview.length ? Math.max(...webview) : null, last: webview.at(-1) ?? null },
    targets, outcome, decimalMegabytes: true,
    definition: `Steady = mean of the last ${STEADY_SAMPLES} samples; sums over the app and its WebView2 process tree.` };
}

export function summarizeStartupMemory({ options, records, rootPid, launchEpochMs, exitCode, errors = [], fixtureKind = null, nativeReadiness = null, nativeFinal = null }) {
  const samples = records.filter((record) => record.type === 'process_memory_sample');
  const ready = records.find((record) => record.type === 'memory_sampler_ready') ?? null;
  const received = records.find((record) => record.type === 'memory_sampler_root_received') ?? null;
  const missingSamples = samples.filter((sample) => !Array.isArray(sample.missingPids) || sample.missingPids.length > 0
    || !Array.isArray(sample.processes) || !sample.processes.some((process) => process.pid === rootPid));
  const identityMatches = Number.isInteger(rootPid) && rootPid > 0 && received?.rootPid === rootPid
    && samples.every((sample) => sample.rootPid === rootPid && Number.isFinite(Date.parse(sample.rootStartedUtc))
      && sample.rootStartedUtc === samples[0]?.rootStartedUtc
      && sample.processes?.find((process) => process.pid === rootPid)?.startedUtc === sample.rootStartedUtc);
  const sampleOrderValid = samples.every((sample, i) => sample.sample === i && Number.isFinite(sample.workingSetBytes)
    && sample.workingSetBytes >= 0 && Number.isFinite(sample.sampleStartedEpochMs) && Number.isFinite(sample.epochMs)
    && Number.isFinite(sample.samplerDurationMs) && sample.samplerDurationMs >= 0
    && sample.epochMs >= sample.sampleStartedEpochMs && sample.sampleStartedEpochMs >= launchEpochMs
    && (i === 0 || sample.sampleStartedEpochMs >= samples[i - 1].sampleStartedEpochMs));
  const complete = exitCode === 0 && errors.length === 0 && Number.isFinite(ready?.epochMs) && ready.epochMs <= launchEpochMs
    && identityMatches && samples.length === options.samples && missingSamples.length === 0 && sampleOrderValid;
  const first = samples[0] ?? null;
  const last = samples.at(-1) ?? null;
  const webviewSamples = samples.filter((sample) => sample.processes?.some((process) => /msedgewebview2/i.test(process.name)));
  const intervals = samples.slice(1).map((sample, i) => sample.sampleStartedEpochMs - samples[i].sampleStartedEpochMs);
  const targetBytes = fixtureKind === 'idle' ? 120_000_000 : fixtureKind === 'ten-notes' ? 400_000_000 : null;
  const nativeConfirmedDuringSampling = nativeReadiness?.confirmed === true && nativeReadiness.rootPid === rootPid
    && nativeReadiness.fixtureKind === fixtureKind && nativeReadiness.observedAtEpochMs >= launchEpochMs
    && nativeReadiness.observedAtEpochMs <= last?.epochMs;
  const nativeConfirmedAfterSampling = nativeFinal?.confirmed === true && nativeFinal.rootPid === rootPid
    && nativeFinal.fixtureKind === fixtureKind && nativeFinal.observedAtEpochMs >= last?.epochMs;
  const firstSampleDelayMs = first ? first.sampleStartedEpochMs - launchEpochMs : null;
  const cadenceWithinLimits = firstSampleDelayMs !== null && firstSampleDelayMs >= 0 && firstSampleDelayMs <= options.intervalMs
    && intervals.every((value) => value >= 0 && value <= 2 * options.intervalMs);
  const acceptanceComplete = complete && targetBytes !== null && webviewSamples.length > 0 && nativeConfirmedDuringSampling
    && nativeConfirmedAfterSampling && cadenceWithinLimits;
  const max = samples.length ? Math.max(...samples.map((sample) => sample.workingSetBytes)) : null;
  return {
    purpose: 'startup-through-observation window; separate from the existing settled idle/ten-note measurement',
    complete, requestedSamples: options.samples, recordedSamples: samples.length, requestedIntervalMs: options.intervalMs,
    samplerReadyEpochMs: ready?.epochMs ?? null, launchEpochMs, rootReceivedEpochMs: received?.epochMs ?? null,
    launchToRootReceivedMs: received && Number.isFinite(launchEpochMs) ? received.epochMs - launchEpochMs : null,
    launchToFirstSampleStartMs: first && Number.isFinite(launchEpochMs) ? firstSampleDelayMs : null,
    launchToFirstSampleCompleteMs: first && Number.isFinite(launchEpochMs) ? first.epochMs - launchEpochMs : null,
    observedSpanMs: first && last ? last.epochMs - first.sampleStartedEpochMs : null,
    observedWorkingSetMaxBytes: max,
    maxActualStartIntervalMs: intervals.length ? Math.max(...intervals) : null,
    maxSamplerDurationMs: samples.length ? Math.max(...samples.map((sample) => sample.samplerDurationMs)) : null,
    missingProcessSampleNumbers: missingSamples.map((sample) => sample.sample), identityMatches, sampleOrderValid,
    samplesWithoutWebview: samples.filter((sample) => !sample.processes?.some((process) => /msedgewebview2/i.test(process.name))).map((sample) => sample.sample),
    firstWebviewSampleNumber: webviewSamples[0]?.sample ?? null,
    acceptance: { fixtureKind, targetBytes, decimalMegabytes: true, complete: acceptanceComplete, nativeConfirmedDuringSampling, nativeConfirmedAfterSampling,
      cadenceWithinLimits, maximumFirstSampleDelayMs: options.intervalMs, maximumSampleStartIntervalMs: 2 * options.intervalMs,
      outcome: acceptanceComplete ? (max <= targetBytes ? 'pass_for_recorded_startup_fixture' : 'fail_for_recorded_startup_fixture') : 'incomplete',
      definition: 'All recorded startup samples, including the initial root-only samples, contribute to the maximum. This does not replace the existing settled measurement or prove an unobserved absolute peak.' },
    resident: residentMemory(samples, fixtureKind, complete),
    nativeReadiness, nativeFinal,
    readiness: ready, rootReceipt: received, exitCode, errors, samples,
    limitations: [
      'Discrete non-atomic process-tree snapshots can miss inter-sample peaks, short-lived processes and orphaned descendants; observed maximum is not an absolute peak.',
      'Working-set totals count shared resident pages for every process mapping; private commit/private working set are separate diagnostics.',
      'The launch-to-first-sample interval is explicitly unobserved. Wall-clock timestamps can be affected by a system clock change.',
      'The sampler and raw CDP observer add overhead. Sampling duration and actual intervals are reported; requested cadence is not guaranteed.',
      'Initial root-only samples before WebView2 creation are retained; they do not demonstrate settled idle or ten-note acceptance.',
      'Native window visibility and isolation are checked during startup and after sampling, not continuously between those observations.',
    ],
  };
}

export async function prepareStartupMemory(profile, options, { spawnProcess = spawn, readyTimeoutMs = 30000 } = {}) {
  const base = path.join(profile, `startup-memory-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`);
  const rawPath = `${base}.jsonl`, stderrPath = `${base}.stderr.log`, reportPath = `${base}.json`;
  const rawFd = fs.openSync(rawPath, 'wx');
  let stderrFd;
  try { stderrFd = fs.openSync(stderrPath, 'wx'); } catch (error) { fs.closeSync(rawFd); throw error; }
  const records = [], errors = [];
  let buffer = '', readyResolve, doneResolve, child, closed = false, rootPid = null, launchEpochMs = null, timeout;
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  const done = new Promise((resolve) => { doneResolve = resolve; });
  function line(value) {
    if (!value.trim()) return;
    try {
      const record = JSON.parse(value.replace(/^\uFEFF/, ''));
      records.push(record);
      if (record.type === 'memory_sampler_ready') {
        if (record.protocolVersion !== 1 || record.samples !== options.samples || record.intervalMs !== options.intervalMs) {
          errors.push('Sampler ready contract mismatch');
          child.kill();
        } else readyResolve(record);
      }
    } catch (error) { errors.push(`Sampler JSON: ${error.message}`); }
  }
  function finish(code) {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    if (buffer) line(buffer);
    fs.closeSync(rawFd); fs.closeSync(stderrFd);
    doneResolve({ exitCode: code });
  }
  try {
    child = spawnProcess('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'performance-memory.ps1'), '-AwaitRoot', '-Samples', String(options.samples), '-IntervalMs', String(options.intervalMs)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      fs.writeSync(rawFd, chunk); buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) { const value = buffer.slice(0, end); buffer = buffer.slice(end + 1); line(value); }
    });
    child.stderr.on('data', (chunk) => fs.writeSync(stderrFd, chunk));
    child.stdin.on('error', (error) => { errors.push(`Sampler input: ${error.message}`); });
    child.once('error', (error) => { errors.push(error.message); finish(null); });
    child.once('close', finish);
  } catch (error) { errors.push(error.message); finish(null); }

  function persist(exitCode, context = {}) {
    const report = { schemaVersion: 1, recordedAt: new Date().toISOString(), ...context, rawPath, stderrPath,
      ...summarizeStartupMemory({ options, records, rootPid, launchEpochMs, exitCode, errors,
        fixtureKind: context.fixtureKind, nativeReadiness: context.nativeReadiness, nativeFinal: context.nativeFinal }) };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    return { path: reportPath, rawPath, stderrPath, report };
  }
  timeout = setTimeout(() => { errors.push('Sampler preparation timeout'); child?.kill(); }, readyTimeoutMs);
  const preparation = await Promise.race([ready.then(() => true), done.then(() => false)]);
  clearTimeout(timeout);
  if (!preparation || closed || errors.length) {
    if (!closed) child.kill();
    const end = await done;
    const result = persist(end.exitCode);
    throw new Error(`Startup sampler failed before app launch; evidence: ${result.path}`);
  }
  return {
    start(pid, epochMs) {
      if (rootPid !== null || closed || !Number.isInteger(pid) || pid <= 0 || !Number.isFinite(epochMs)) throw new Error('Invalid/repeated startup sampler start');
      rootPid = pid; launchEpochMs = epochMs;
      timeout = setTimeout(() => { errors.push('Sampler completion timeout'); child.kill(); }, Math.max(120000, options.samples * options.intervalMs * 6 + 30000));
      child.stdin.end(JSON.stringify({ rootPid }) + '\n');
    },
    async wait() { return await done; },
    async complete(context) { const end = await done; return persist(end.exitCode, context); },
    async cancel(reason, context) {
      errors.push(reason);
      if (!closed) child.kill();
      const end = await done;
      return persist(end.exitCode, context);
    },
  };
}
