import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeCdpMemory } from './cdp-memory-summary.mjs';
const input = () => ({ mode: 'delayed', memory: { complete: true, acceptance: { cadenceWithinLimits: true },
  samples: Array.from({ length: 60 }, (_, sample) => ({ sample, sampleStartedEpochMs: 1000 + sample * 1000, epochMs: 1100 + sample * 1000,
    workingSetBytes: 200, privateCommitBytes: 180, privateWorkingSetBytes: 50 })) },
  firstCdpEpochMs: 60101, attachedEpochMs: 60200, postIdentity: { confirmed: true }, shutdown: { normalQuit: true, portClosed: true } });
test('delayed attachment must follow the final sample', () => {
  const value = input(); assert.equal(summarizeCdpMemory(value).validRun, true);
  value.firstCdpEpochMs = 60100; assert.equal(summarizeCdpMemory(value).validRun, false);
});
test('missing private working set stays null instead of zero or a pass claim', () => {
  const value = input(); value.memory.samples[2].privateWorkingSetBytes = null;
  const result = summarizeCdpMemory(value);
  assert.equal(result.privateWorkingSet, null); assert.deepEqual(result.privateWorkingSetErrorSamples, [2]);
  assert.equal(result.privateCommit.steadyMeanBytes, 180); assert.equal(result.productAcceptance, 'not_judged');
});
test('identity, sampler completeness, attachment during steady window and graceful closure are mandatory', () => {
  for (const change of [v => { v.postIdentity.confirmed = false; }, v => { v.memory.complete = false; },
    v => { v.shutdown.portClosed = false; }, v => { v.memory.samples[0].privateCommitBytes = null; },
    v => { v.mode = 'early'; }, v => { v.memory.samples.pop(); }]) {
    const value = input(); change(value); assert.equal(summarizeCdpMemory(value).validRun, false);
  }
  const early = input(); early.mode = 'early'; early.firstCdpEpochMs = 2000; early.attachedEpochMs = 2100;
  assert.equal(summarizeCdpMemory(early).validRun, true);
});
