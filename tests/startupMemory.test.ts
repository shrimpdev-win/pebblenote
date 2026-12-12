import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startupMemoryOptions, summarizeStartupMemory, prepareStartupMemory } from './native/startup-memory.mjs';

const rootStartedUtc = '2026-10-21T00:00:00.000Z';
const launchEpochMs = Date.parse(rootStartedUtc);
const options = { samples: 2, intervalMs: 1000 };
function sample(index: number, ws: number, webview = false) {
  return { type: 'process_memory_sample', sample: index, rootPid: 42, rootStartedUtc,
    sampleStartedEpochMs: launchEpochMs + 20 + index * 1000, epochMs: launchEpochMs + 30 + index * 1000,
    samplerDurationMs: 10, workingSetBytes: ws, missingPids: [],
    processes: [{ pid: 42, name: 'pebblenote.exe', startedUtc: rootStartedUtc },
      ...(webview ? [{ pid: 43, name: 'msedgewebview2.exe', startedUtc: rootStartedUtc }] : [])] };
}
function input(samples = [sample(0, 100_000_000), sample(1, 110_000_000, true)]) {
  return { options, rootPid: 42, launchEpochMs, exitCode: 0, fixtureKind: 'idle',
    nativeReadiness: { confirmed: true, fixtureKind: 'idle', rootPid: 42, observedAtEpochMs: launchEpochMs + 500 },
    nativeFinal: { confirmed: true, fixtureKind: 'idle', rootPid: 42, observedAtEpochMs: launchEpochMs + 1100 },
    records: [{ type: 'memory_sampler_ready', epochMs: launchEpochMs - 1000 },
      { type: 'memory_sampler_root_received', rootPid: 42, epochMs: launchEpochMs + 10 }, ...samples] };
}

test('startup memory is opt-in and preserves bounded integer sampling options', () => {
  assert.equal(startupMemoryOptions(undefined), null);
  assert.equal(startupMemoryOptions(false), null);
  assert.deepEqual(startupMemoryOptions(true), { samples: 60, intervalMs: 1000 });
  assert.deepEqual(startupMemoryOptions({ samples: 120, intervalMs: 250 }), { samples: 120, intervalMs: 250 });
  for (const bad of [null, [], 'true', { samples: 0 }, { samples: 121 }, { samples: 1.5 }, { intervalMs: 0 }, { intervalMs: 10001 }]) {
    assert.throws(() => startupMemoryOptions(bad));
  }
});

test('startup gate includes the initial root-only peak and keeps decimal MB targets', () => {
  const report = summarizeStartupMemory(input());
  assert.equal(report.complete, true);
  assert.deepEqual(report.samplesWithoutWebview, [0]);
  assert.equal(report.firstWebviewSampleNumber, 1);
  assert.equal(report.launchToFirstSampleStartMs, 20);
  assert.equal(report.launchToFirstSampleCompleteMs, 30);
  assert.equal(report.acceptance.targetBytes, 120_000_000);
  assert.equal(report.acceptance.outcome, 'pass_for_recorded_startup_fixture');
  const peak = summarizeStartupMemory(input([sample(0, 120_000_001), sample(1, 70_000_000, true)]));
  assert.equal(peak.acceptance.outcome, 'fail_for_recorded_startup_fixture');
  const ten = input([sample(0, 400_000_000), sample(1, 90_000_000, true)]);
  ten.fixtureKind = 'ten-notes'; ten.nativeReadiness.fixtureKind = 'ten-notes'; ten.nativeFinal.fixtureKind = 'ten-notes';
  assert.equal(summarizeStartupMemory(ten).acceptance.outcome, 'pass_for_recorded_startup_fixture');
});

test('resident memory is judged on the steady private working set and commit', () => {
  const resident = (privateWs: number, commit: number) => input(Array.from({ length: 12 }, (_, i) => ({
    ...sample(i, 300_000_000 - i * 10_000_000, i > 0),
    privateWorkingSetBytes: i < 2 ? 90_000_000 : privateWs, privateCommitBytes: i < 2 ? 200_000_000 : commit,
  })));
  const quiet = resident(30_000_000, 130_000_000);
  quiet.options = { samples: 12, intervalMs: 1000 };
  const report = summarizeStartupMemory(quiet).resident;
  assert.deepEqual(report.privateWorkingSet, { maxBytes: 90_000_000, maxSample: 0, steadyMeanBytes: 30_000_000, steadySamples: 10 });
  assert.equal(report.privateCommit.steadyMeanBytes, 130_000_000);
  assert.equal(report.workingSet.steadyMeanBytes, 235_000_000);
  assert.deepEqual(report.webview2Processes, { max: 1, last: 1 });
  assert.equal(report.outcome, 'pass_for_recorded_startup_fixture');
  const heavy = resident(30_000_000, 140_000_001);
  heavy.options = { samples: 12, intervalMs: 1000 };
  assert.equal(summarizeStartupMemory(heavy).resident.outcome, 'fail_for_recorded_startup_fixture');
  assert.equal(summarizeStartupMemory(input()).resident.outcome, 'not_judged', 'samples without private metrics are not judged');
});

test('missing, reordered, reused or unreadable processes and unconfirmed native windows never pass', () => {
  const cases = [input([]), input([sample(0, 1)]), input([sample(1, 1), sample(0, 1, true)]), input()];
  cases[3].records[2].missingPids = [43];
  const reused = input(); reused.records[3].rootStartedUtc = '2026-10-21T00:01:00Z'; cases.push(reused);
  const failed = input(); failed.exitCode = 1; cases.push(failed);
  const noWebview = input([sample(0, 1), sample(1, 1)]); cases.push(noWebview);
  const notReady = input(); notReady.nativeReadiness.confirmed = false; cases.push(notReady);
  const lateReady = input(); lateReady.nativeReadiness.observedAtEpochMs = launchEpochMs + 5000; cases.push(lateReady);
  const closedNote = input(); closedNote.nativeFinal.confirmed = false; cases.push(closedNote);
  for (const value of cases) assert.equal(summarizeStartupMemory(value).acceptance.outcome, 'incomplete');
});

test('sampler handshake precedes owned PID input and completion retains raw data', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-startup-contract-'));
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  child.kill = () => { child.stdout.end(); child.stderr.end(); queueMicrotask(() => child.emit('close', 1)); };
  let supplied = false;
  child.stdin.on('data', (chunk: Buffer) => {
    supplied = true;
    assert.deepEqual(JSON.parse(chunk.toString()), { rootPid: 42 });
    const data = input();
    for (const record of data.records.slice(1)) child.stdout.write(JSON.stringify(record) + '\n');
    child.stdout.end(); child.stderr.end();
    queueMicrotask(() => child.emit('close', 0));
  });
  try {
    const sampler = await prepareStartupMemory(profile, options, { spawnProcess: (_exe: string, args: string[]) => {
      assert.ok(args.includes('-AwaitRoot'));
      queueMicrotask(() => child.stdout.write(JSON.stringify({ type: 'memory_sampler_ready', protocolVersion: 1,
        epochMs: launchEpochMs - 1000, ...options }) + '\n'));
      return child;
    } });
    assert.equal(supplied, false);
    sampler.start(42, launchEpochMs);
    assert.throws(() => sampler.start(43, launchEpochMs));
    await sampler.wait();
    const result = await sampler.complete({ fixtureKind: 'idle', nativeReadiness: input().nativeReadiness, nativeFinal: input().nativeFinal });
    assert.equal(result.report.complete, true);
    assert.equal(result.report.acceptance.outcome, 'pass_for_recorded_startup_fixture');
    assert.equal(fs.readFileSync(result.rawPath, 'utf8').trim().split('\n').length, 4);
    assert.equal(JSON.parse(fs.readFileSync(result.path, 'utf8')).recordedSamples, 2);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('large startup or sampling gaps keep observed maxima but invalidate acceptance', () => {
  const late = input();
  late.records[2].sampleStartedEpochMs = launchEpochMs + 1001;
  late.records[2].epochMs = launchEpochMs + 1010;
  const lateReport = summarizeStartupMemory(late);
  assert.equal(lateReport.complete, true);
  assert.equal(lateReport.acceptance.cadenceWithinLimits, false);
  assert.equal(lateReport.acceptance.outcome, 'incomplete');
  assert.equal(lateReport.observedWorkingSetMaxBytes, 110_000_000);
  const gap = input();
  gap.records[3].sampleStartedEpochMs = launchEpochMs + 2021;
  gap.records[3].epochMs = launchEpochMs + 2030;
  gap.nativeFinal.observedAtEpochMs = launchEpochMs + 2100;
  const gapReport = summarizeStartupMemory(gap);
  assert.equal(gapReport.complete, true);
  assert.equal(gapReport.maxActualStartIntervalMs, 2001);
  assert.equal(gapReport.acceptance.outcome, 'incomplete');
});

test('a sampler that exits before readiness cannot authorize app launch and keeps its errors', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-startup-failure-'));
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  let supplied = false;
  child.stdin.on('data', () => { supplied = true; });
  try {
    await assert.rejects(prepareStartupMemory(profile, options, { spawnProcess: () => {
      queueMicrotask(() => { child.stderr.write('fixture compilation error'); child.stderr.end(); child.stdout.end(); child.emit('close', 1); });
      return child;
    } }), /before app launch/);
    assert.equal(supplied, false);
    const reportFile = fs.readdirSync(profile).find((file) => file.endsWith('.json'))!;
    const report = JSON.parse(fs.readFileSync(path.join(profile, reportFile), 'utf8'));
    assert.equal(report.complete, false);
    assert.equal(report.recordedSamples, 0);
    assert.equal(report.acceptance.outcome, 'incomplete');
    assert.equal(fs.readFileSync(report.stderrPath, 'utf8'), 'fixture compilation error');
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('canceling startup collection preserves partial samples and never produces PASS', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-startup-cancel-'));
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  child.kill = () => { child.stdout.end(); child.stderr.end(); queueMicrotask(() => child.emit('close', null)); };
  child.stdin.on('data', () => {
    for (const record of input().records.slice(1, 3)) child.stdout.write(JSON.stringify(record) + '\n');
  });
  try {
    const sampler = await prepareStartupMemory(profile, options, { spawnProcess: () => {
      queueMicrotask(() => child.stdout.write(JSON.stringify({ type: 'memory_sampler_ready', protocolVersion: 1,
        epochMs: launchEpochMs - 1000, ...options }) + '\n'));
      return child;
    } });
    sampler.start(42, launchEpochMs);
    const result = await sampler.cancel('fixture isolation failure', { fixtureKind: 'idle' });
    assert.equal(result.report.recordedSamples, 1);
    assert.equal(result.report.complete, false);
    assert.equal(result.report.acceptance.outcome, 'incomplete');
    assert.deepEqual(result.report.errors, ['fixture isolation failure']);
    assert.equal(fs.readFileSync(result.rawPath, 'utf8').trim().split('\n').length, 3);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});
