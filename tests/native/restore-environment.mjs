import assert from 'node:assert/strict';

export const RESTORE_OVERRIDE = 'PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY';

export function restoreOverrideKeys(environment) {
  return Object.keys(environment).filter((key) => key.toUpperCase() === RESTORE_OVERRIDE);
}

// Applies only to the restore diagnostic override, never to other app settings.
export function checkAbsentRestoreOverride(environment, required) {
  assert.deepEqual(required, [RESTORE_OVERRIDE], 'Only the restore override absence contract is supported');
  assert.equal(restoreOverrideKeys(environment).length, 0, 'Effective child environment must omit the restore concurrency override');
  return { key: RESTORE_OVERRIDE, absent: true, boundary: 'Exact environment object passed to child_process.spawn' };
}

export function removeInheritedRestoreOverride(environment) {
  const keys = restoreOverrideKeys(environment);
  for (const key of keys) delete environment[key];
  return keys.length;
}
