// This diagnostic never replaces startup-memory's native-readiness acceptance gate.
export function summarizeCdpMemory({ mode, memory, firstCdpEpochMs, attachedEpochMs, postIdentity, shutdown }) {
  const samples = memory?.samples ?? [];
  const last = samples.at(-1)?.epochMs;
  const attachBoundaryValid = Number.isFinite(firstCdpEpochMs) && Number.isFinite(last)
    && Number.isFinite(attachedEpochMs) && attachedEpochMs >= firstCdpEpochMs
    && (mode === 'delayed' ? firstCdpEpochMs > last : mode === 'early' && attachedEpochMs < samples.at(-10)?.sampleStartedEpochMs);
  const series = (key) => {
    const values = samples.map((sample) => sample[key]);
    if (!values.length || !values.every((value) => Number.isFinite(value) && value >= 0)) return null;
    return { maxBytes: Math.max(...values), steadyMeanBytes: Math.round(values.slice(-10).reduce((sum, value) => sum + value, 0) / 10) };
  };
  const privateCommit = series('privateCommitBytes');
  const privateWorkingSet = series('privateWorkingSetBytes');
  return { mode, validRun: memory?.complete === true && samples.length === 60
      && memory?.acceptance?.cadenceWithinLimits === true && attachBoundaryValid && Boolean(privateCommit)
      && postIdentity?.confirmed === true && shutdown?.normalQuit === true && shutdown?.portClosed === true,
    attachBoundaryValid, firstCdpEpochMs, lastSampleEpochMs: last ?? null,
    nativeIdentityObservedDuringSampling: false, postHocNativeIdentityConfirmed: postIdentity?.confirmed === true,
    workingSet: series('workingSetBytes'), privateCommit, privateWorkingSet,
    privateWorkingSetComplete: privateWorkingSet !== null,
    privateWorkingSetErrorSamples: samples.filter((sample) => !Number.isFinite(sample.privateWorkingSetBytes)).map((sample) => sample.sample),
    productAcceptance: 'not_judged', score: null,
    boundary: 'Same devtools-enabled validation EXE and debugging-port setting. Compares early page-CDP attachment with attachment only after sampling. Does not isolate compile-time devtools, the debugging server, or production-build overhead. Identity is verified after sampling in both arms.' };
}
