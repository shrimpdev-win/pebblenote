import test from 'node:test';
import assert from 'node:assert/strict';
import { RESTORE_OVERRIDE, checkAbsentRestoreOverride, removeInheritedRestoreOverride } from './restore-environment.mjs';

test('default restore environment removes only the inherited override including Windows case aliases', () => {
  const inherited = { PATH: 'owned fixture path', pebblenote_validation_restore_concurrency: 'legacy', [RESTORE_OVERRIDE]: '2', OTHER_SETTING: 'preserved' };
  assert.equal(removeInheritedRestoreOverride(inherited), 2);
  assert.deepEqual(inherited, { PATH: 'owned fixture path', OTHER_SETTING: 'preserved' });
  assert.equal(checkAbsentRestoreOverride(inherited, [RESTORE_OVERRIDE]).absent, true);
});

test('an empty, undefined or configured override is not proof of variable absence', () => {
  for (const value of ['', undefined, '2', 'legacy']) {
    assert.throws(() => checkAbsentRestoreOverride({ [RESTORE_OVERRIDE]: value }, [RESTORE_OVERRIDE]), /must omit/);
  }
  assert.throws(() => checkAbsentRestoreOverride({}, ['UNRELATED_SETTING']), /Only the restore/);
});
