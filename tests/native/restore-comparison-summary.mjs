// Validation of the restored fixture is separate from the unchanged memory acceptance targets.
export function summarizeRestoreComparison({ mode, report, trace, notes, expectedIds, requireMemoryPolicy = false }) {
  const expected = new Set(expectedIds.map((id) => `note-${id}`));
  const visible = trace.filter((e) => e.event === 'note_surface_visible' && expected.has(e.details?.label));
  const ready = trace.filter((e) => e.event === 'note_surface_ready' && expected.has(e.details?.label));
  const policy = trace.find((e) => e.event === 'restore_policy')?.details;
  const complete = trace.find((e) => e.event === 'restore_complete')?.details;
  const invalidEvents = trace.filter((e) => ['restore_candidate_timeout', 'restore_candidate_fallback', 'restore_cancelled'].includes(e.event));
  const failures = [];
  const bounded = mode === 'candidate' || mode === 'default';
  if (!['baseline', 'candidate', 'default'].includes(mode)) failures.push('Unknown restore policy mode');
  if (!report?.complete || !report?.acceptance?.complete || report.recordedSamples !== 60) failures.push('Incomplete memory sampling/readiness/cadence');
  if (expected.size !== 10 || notes.length !== 10 || new Set(notes.map((n) => n.label)).size !== 10
    || notes.some((n) => !expected.has(n.label) || !n.passed)) failures.push('All ten complete editable note bodies were not verified without errors');
  if (visible.length !== 10 || new Set(visible.map((e) => e.details.label)).size !== 10) failures.push('Missing or repeated first-visible trace');
  const end = report?.samples?.at(-1)?.epochMs;
  for (const event of visible) {
    const note = notes.find((n) => n.label === event.details.label);
    const initialReady = ready.find((e) => e.details.label === event.details.label && e.details.generation === event.details.generation);
    if (!initialReady || initialReady.epochMs > event.epochMs || String(event.details.generation) !== String(note?.generation)
      || event.epochMs < report.launchEpochMs || event.epochMs > end) failures.push(`Invalid ready/visible generation or sampling time: ${event.details.label}`);
  }
  if (bounded) {
    if (policy?.concurrency !== 2 || complete?.concurrencyRequested !== 2 || complete?.validCandidate !== true || invalidEvents.length) failures.push('Candidate policy did not complete without timeout/fallback/cancellation');
  } else if (policy?.concurrency !== null || !complete || complete.concurrencyRequested !== null || invalidEvents.length) {
    failures.push('Baseline did not retain the original restore policy');
  }
  const begins = trace.filter((e) => e.event === 'restore_create_begin' && expected.has(e.details?.label));
  const ends = trace.filter((e) => e.event === 'restore_create_end' && expected.has(e.details?.label));
  if (begins.length !== 10 || new Set(begins.map((e) => e.details.label)).size !== 10
    || ends.length !== 10 || new Set(ends.map((e) => e.details.label)).size !== 10 || ends.some((e) => e.details.succeeded !== true)) {
    failures.push('Every restored note must have one successful creation trace');
  }
  const pending = new Map(), loading = new Set();
  let maximumPending = 0, maximumLoading = 0;
  for (const event of trace) {
    const details = event.details, label = details?.label;
    if (!expected.has(label)) continue;
    if (event.event === 'restore_create_begin') {
      loading.add(label); maximumLoading = Math.max(maximumLoading, loading.size);
      if (details.bounded !== bounded || !Number.isSafeInteger(details.inFlight) || details.inFlight !== pending.size) {
        failures.push(`Policy/in-flight trace disagrees with reconstructed pending notes: ${label}`);
      }
      if (bounded) {
        if (pending.has(label)) failures.push(`Repeated pending creation: ${label}`);
        pending.set(label, null); maximumPending = Math.max(maximumPending, pending.size);
        if (pending.size > 2) failures.push('Bounded restore exceeded two pending surfaces');
      }
    } else if (event.event === 'restore_create_end' && bounded) {
      if (!pending.has(label) || !Number.isSafeInteger(details.generation) || details.generation <= 0) failures.push(`Invalid pending creation generation: ${label}`);
      pending.set(label, details.generation);
    } else if (event.event === 'restore_slot_released' && bounded) {
      if (!pending.has(label) || pending.get(label) !== details.generation) failures.push(`Released another pending generation: ${label}`);
      pending.delete(label);
    } else if (event.event === 'note_surface_ready') {
      loading.delete(label);
    }
  }
  if (loading.size || (bounded && pending.size)) failures.push('Restore did not drain all loading/pending fixture surfaces');
  if (bounded && maximumLoading > 2) failures.push('Observed creation/readiness events exceed the two-surface limit');
  if ((mode === 'default' || complete?.inFlight !== undefined) && complete?.inFlight !== 0) failures.push('Completion retained pending surfaces');
  // Read only the recorded sampling window: post-sample CDP/status reads cannot
  // repair a stale Normal state that was present while memory was measured.
  const sampledMemoryTargets = trace.filter((event) => event.event === 'webview_memory_target' && expected.has(event.details?.label)
    && Number.isFinite(event.epochMs) && event.epochMs >= report.launchEpochMs && event.epochMs <= end);
  const memoryObservationsAt = (epochMs) => [...expected].map((label) => ({ label,
    lastMemoryTarget: sampledMemoryTargets.findLast((event) => event.details.label === label && event.epochMs <= epochMs) ?? null }));
  const memoryPolicy = { required: requireMemoryPolicy, sampledThroughEpochMs: end,
    boundary: 'Latest recorded memory target per restored note at each of the last ten sample completion epochs used by the resident mean. Later trace events are excluded; no continuous or inter-sample state guarantee is implied.',
    observations: memoryObservationsAt(end), steadySampleChecks: [] };
  if (requireMemoryPolicy) {
    const steadySamples = report.samples?.slice(-10) ?? [];
    if (steadySamples.length !== 10 || steadySamples.some((sample) => !Number.isFinite(sample.epochMs))) {
      failures.push('All ten resident-mean sample timestamps are required for the memory policy');
    }
    for (const sample of steadySamples) {
      const observations = memoryObservationsAt(sample.epochMs);
      const failedLabels = [];
      for (const { label, lastMemoryTarget } of observations) {
        const target = lastMemoryTarget?.details;
        if (!target || target.request !== 'refresh' || target.level !== 'low' || target.stage !== 'controller'
          || target.succeeded !== true || target.nativeVisible !== true || target.nativeForeground !== false
          || target.errorCode !== null || target.activityError !== null) failedLabels.push(label);
      }
      memoryPolicy.steadySampleChecks.push({ sample: sample.sample, epochMs: sample.epochMs, passed: failedLabels.length === 0, failedLabels, observations });
      if (failedLabels.length) failures.push(`Resident sample ${sample.sample} lacks successful native-inactive refresh Low: ${failedLabels.join(', ')}`);
    }
  }
  return {
    mode, validRun: failures.length === 0, failures, policy, complete, invalidEvents,
    observedMaximumPending: bounded ? maximumPending : null, observedMaximumLoading: maximumLoading,
    pendingAfterTrace: pending.size, policyEnvironmentBoundary: mode === 'default' ? 'Runner requires no configured or inherited restore override.' : 'Runner requires explicit legacy/2 override.',
    firstVisibleAfterLaunchMs: visible.length ? Math.min(...visible.map((e) => e.epochMs)) - report.launchEpochMs : null,
    lastVisibleAfterLaunchMs: visible.length ? Math.max(...visible.map((e) => e.epochMs)) - report.launchEpochMs : null,
    visibleTimingBoundary: 'note_surface_visible is recorded after native show/focus/refresh succeeds; it is not a physical pixel-paint timestamp.',
    visible, ready, notes, memoryPolicy,
    memory: { acceptance: report?.acceptance, resident: report?.resident, observedWorkingSetMaxBytes: report?.observedWorkingSetMaxBytes,
      recordedSamples: report?.recordedSamples, launchToFirstSampleStartMs: report?.launchToFirstSampleStartMs,
      maxActualStartIntervalMs: report?.maxActualStartIntervalMs },
    boundary: 'validRun describes measurement/fixture/policy validity, not passing the unchanged memory targets or proving a performance improvement.',
  };
}
