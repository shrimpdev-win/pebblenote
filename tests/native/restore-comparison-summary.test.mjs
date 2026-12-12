import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRestoreComparison } from './restore-comparison-summary.mjs';

function fixture(mode = 'candidate') {
  const ids = Array.from({ length: 10 }, (_, i) => i + 1);
  const bounded = mode !== 'baseline';
  return { mode, expectedIds: ids,
    report: { complete: true, recordedSamples: 60, launchEpochMs: 1000, samples: [{ epochMs: 61_000 }],
      acceptance: { complete: true, outcome: 'fail_for_recorded_startup_fixture' }, observedWorkingSetMaxBytes: 569_000_000 },
    trace: [
      { event: 'restore_policy', details: { concurrency: bounded ? 2 : null } },
      ...ids.flatMap((id) => [
        { event: 'restore_create_begin', epochMs: 1960 + id * 100, details: { label: `note-${id}`, bounded, inFlight: 0 } },
        { event: 'restore_create_end', epochMs: 1970 + id * 100, details: { label: `note-${id}`, generation: id, succeeded: true } },
        { event: 'note_surface_ready', epochMs: 2000 + id * 100, details: { label: `note-${id}`, generation: id } },
        { event: 'note_surface_visible', epochMs: 2010 + id * 100, details: { label: `note-${id}`, generation: id } },
        ...(bounded ? [{ event: 'restore_slot_released', epochMs: 2020 + id * 100, details: { label: `note-${id}`, generation: id, reason: 'ready' } }] : []),
      ]),
      { event: 'restore_complete', details: { concurrencyRequested: bounded ? 2 : null, validCandidate: bounded ? true : null, inFlight: 0 } },
    ],
    notes: ids.map((id) => ({ label: `note-${id}`, generation: String(id), passed: true })),
  };
}

test('valid comparison retains a failed memory target and computes first/last visible times', () => {
  for (const mode of ['baseline', 'candidate', 'default']) {
    const result = summarizeRestoreComparison(fixture(mode));
    assert.equal(result.validRun, true);
    assert.equal(result.memory.acceptance.outcome, 'fail_for_recorded_startup_fixture');
    assert.equal(result.firstVisibleAfterLaunchMs, 1110);
    assert.equal(result.lastVisibleAfterLaunchMs, 2010);
  }
});

test('default policy must report and obey a drained two-surface queue', () => {
  const valid = summarizeRestoreComparison(fixture('default'));
  assert.equal(valid.policy.concurrency, 2);
  assert.equal(valid.observedMaximumPending, 1);
  assert.equal(valid.pendingAfterTrace, 0);
  for (const corrupt of [
    (value) => { value.trace[0].details.concurrency = null; },
    (value) => { value.trace.find((e) => e.event === 'restore_create_begin').details.inFlight = 2; },
    (value) => { value.trace.find((e) => e.event === 'restore_create_begin').details.bounded = false; },
    (value) => { value.trace.find((e) => e.event === 'restore_create_end').details.succeeded = false; },
    (value) => { value.trace.find((e) => e.event === 'restore_slot_released').details.generation = 99; },
    (value) => { value.trace = value.trace.filter((e) => e.event !== 'restore_slot_released'); },
    (value) => { value.trace.at(-1).details.inFlight = 1; },
  ]) {
    const value = fixture('default'); corrupt(value);
    assert.equal(summarizeRestoreComparison(value).validRun, false);
  }
});

test('candidate fallback invalidates the run even when all ten note bodies finish loading', () => {
  const value = fixture();
  value.trace.push({ event: 'restore_candidate_fallback', details: { validCandidate: false } });
  assert.equal(summarizeRestoreComparison(value).validRun, false);
});

test('memory policy uses the last sampled native refresh and cannot be repaired after sampling', () => {
  const sample = () => {
    const value = fixture('default');
    value.requireMemoryPolicy = true;
    value.report.samples = Array.from({ length: 60 }, (_, sample) => ({ sample, sampleStartedEpochMs: 1900 + sample * 1000, epochMs: 2000 + sample * 1000 }));
    value.trace.push(...value.expectedIds.map((id) => ({ event: 'webview_memory_target', epochMs: 5000,
      details: { label: `note-${id}`, request: 'refresh', level: 'low', stage: 'controller', succeeded: true,
        nativeVisible: true, nativeForeground: false, errorCode: null, activityError: null } })));
    return value;
  };
  assert.equal(summarizeRestoreComparison(sample()).validRun, true);
  for (const corrupt of [
    (value) => { value.trace.at(-1).details.level = 'normal'; },
    (value) => { value.trace.at(-1).details.request = 'low'; },
    (value) => { value.trace.at(-1).details.succeeded = false; },
    (value) => { value.trace.at(-1).details.activityError = 'expired HWND'; },
    (value) => { delete value.trace.at(-1).details.activityError; },
    (value) => { value.trace.at(-1).details.errorCode = -1; },
    (value) => { value.trace.at(-1).details.nativeForeground = true; },
    (value) => { value.trace.at(-1).details.nativeVisible = false; },
    (value) => { value.trace.at(-1).details.stage = 'dispatch'; },
    (value) => { value.trace.at(-1).epochMs = 999; },
    (value) => { value.trace.at(-1).epochMs = 62_000; },
    (value) => {
      const laterLow = structuredClone(value.trace.at(-1)); laterLow.epochMs = 62_000;
      value.trace.at(-1).details.level = 'normal'; value.trace.push(laterLow);
    },
  ]) {
    const value = sample(); corrupt(value);
    assert.equal(summarizeRestoreComparison(value).validRun, false);
  }
  const laterActivation = sample();
  const target = structuredClone(laterActivation.trace.at(-1));
  target.epochMs = 62_000; target.details.level = 'normal'; target.details.nativeForeground = true;
  laterActivation.trace.push(target);
  assert.equal(summarizeRestoreComparison(laterActivation).validRun, true, 'Later events cannot change the sampled policy');

  const lateLow = sample();
  const lastOnlyLow = structuredClone(lateLow.trace.at(-1)); lastOnlyLow.epochMs = 60_500;
  lateLow.trace.at(-1).details.level = 'normal'; lateLow.trace.push(lastOnlyLow);
  const lateResult = summarizeRestoreComparison(lateLow);
  assert.equal(lateResult.memoryPolicy.observations.at(-1).lastMemoryTarget.details.level, 'low');
  assert.equal(lateResult.memoryPolicy.steadySampleChecks.at(-1).passed, true);
  assert.equal(lateResult.memoryPolicy.steadySampleChecks.filter((check) => !check.passed).length, 9);
  assert.equal(lateResult.validRun, false, 'Low at only the final sample cannot validate nine Normal samples in the resident mean');
});

test('every full body, generation and visible event must be verified inside the sampling interval', () => {
  for (const corrupt of [
    (value) => { value.notes[9].passed = false; },
    (value) => { value.notes[9].generation = '999'; },
    (value) => { value.trace.find((e) => e.event === 'note_surface_visible').epochMs = 62_000; },
    (value) => { value.trace.push(value.trace.find((e) => e.event === 'note_surface_visible')); },
    (value) => { value.report.acceptance.complete = false; },
  ]) {
    const value = fixture(); corrupt(value);
    assert.equal(summarizeRestoreComparison(value).validRun, false);
  }
});
